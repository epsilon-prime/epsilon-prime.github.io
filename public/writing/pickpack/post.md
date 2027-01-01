In this blog we introduce **PickPack**, a state-of-the-art training-free context extension method that lets a model operate far past the context window it was trained on, while reducing the cost of attention involved in the computation.

Pick Pack modifies the way we compute attention and functionally is composed of two operations compatible with a single FlashAttention pass:

1. **Pack:** maps every query–key pair back into the trained window, using any training-free position map such as Position Interpolation, DCA or Jet-Long. This helps to bring the context into in-distribution relative positions.

2. **Pick** skips the blocks of keys with negligible attention mass.  This helps reducing the congestion of tokens while also reducing the computational cost. Thus, PICK helps with both accuracy and speed!

Before going into the workings of PickPack, let us understand the problem better.

## What is context extension?

A model's **context window** $W$ is the length of the longest input sequence that it was trained on. Most open models are trained on 32K to 256K tokens, yet agents, coding assistants and retrieval pipelines now need to handle millions. **Context extension** means making a model work on inputs longer than the window $W$ it was trained on. One way is to keep training it on longer sequences, which needs longer training data and an equally larger compute capacity. **Training-free** context extension leaves the weights alone and changes only how attention is computed at inference, so it applies to any pretrained checkpoint without modification.

Training-free context extension has mostly been a question of *positions*. Position Interpolation, Self-Extend, DCA, Jet-Long and others remap the positions attention sees so that they stay inside the trained window, and then attend to every key. PickPack keeps these maps and adds *sparsity*: it also changes how many keys each query attends to.

### Two problems past the training window

Stretching a model beyond its trained window $W$ runs into two problems.

**Distances the model has never seen.** With rotary position embeddings (RoPE), attention sees the *distance* $i - j$ between a query at position $i$ and a key at position $j$, and in training that distance never went past $W$. At 4× the window, more than half of all query–key pairs are farther apart than anything seen in training.

**Too many keys, and too much compute.** Even with every distance back in range, a query at position one million still spreads its softmax over a million keys, while in training it never saw more than $W$. Attention gets flatter and the mass on the relevant evidence gets diluted ([Han et al., 2024](https://arxiv.org/abs/2308.16137); [Nakanishi, 2025](https://arxiv.org/abs/2501.19399)). On top of this, every extra token costs quadratically: dense prefill on Qwen3-8B takes 15 s at 128K tokens and 760 s at 1M, 50 times longer for 8 times the tokens. The figure shows how all three grow with the context.

<div class="widget" data-widget="grow"></div>

The first problem is about *where* keys sit, and **Pack** addresses it by mapping every distance back into the trained range. The second is about *how many* keys each query attends to, which no position map changes; **Pick** addresses it by skipping the blocks of keys that contribute little to the output. Let us now look at it in detail.

## Pack: a map that keeps distances in range

A **Pack recipe** gives every query–key pair new positions $\phi_q(i,j)$ and $\phi_k(i,j)$. It is valid if every mapped distance stays inside the trained range:

$$0 \le \phi_q(i,j) - \phi_k(i,j) \le W-1 .$$

Most training-free extension methods are Pack recipes, and they differ in how they fit a long sequence into that range. Position Interpolation ([Chen et al., 2023](https://arxiv.org/abs/2306.15595)) divides every position by $L/W$ for a context of $L$ tokens. ReRoPE ([Su, 2023](https://kexue.fm/archives/9708)) caps distances at a fixed value. Self-Extend ([Jin et al., 2024](https://proceedings.mlr.press/v235/jin24b.html)) and Jet-Long ([Tang et al., 2026](https://arxiv.org/abs/2607.07740)) keep nearby keys at their true positions and group far ones by floor division, which Jet-Long writes with a local window $w$ and a group size $G = \lceil L/W \rceil$:

$$\big(\phi_q, \phi_k\big) = \begin{cases} (i,\ j), & i - j < w, \\ \big(\lfloor i/G \rfloor,\ \lfloor j/G \rfloor\big), & \text{otherwise.} \end{cases}$$

DCA ([An et al., 2024](https://proceedings.mlr.press/v235/an24b.html)) splits the sequence into chunks and reuses the same positions inside each one. 

The figure below compares four of these maps on a model trained with a 32K window. Hover over the matrix to zoom in on 16 consecutive keys.

<div class="widget" data-widget="pack"></div>

The zoom shows the trade-offs. PI keeps neighbouring tokens apart, but at fractional positions between the ones the model saw in training. Jet-Long uses only positions the model has seen, but gives $G$ neighbouring tokens the same one. DCA keeps neighbours one position apart, but repeats the same positions in every chunk. Each map brings every distance back into range, but each query still attends to every preceding key.

## Pick: skip tiles inside the FlashAttention loop

FlashAttention splits the queries and keys into blocks and, for each block of queries, it loops over the key blocks one tile at a time. To compute the softmax in one pass it keeps a **running maximum** $u$ of the scores seen so far for each query row.

<figure class="img" style="margin:28px 0"><img style="display:block;width:100%;max-width:100%;height:auto;border-radius:8px" src="assets/flashattention_tiles.svg" alt="FlashAttention walks one block of queries over the key tiles, keeping a running maximum u, running sum l and output accumulator O on-chip; the full attention matrix is never written to memory."></figure>

A **Pick rule** decides, inside that loop, whether to compute a tile, using only the tile's scores under the Pack map and a fixed-size summary per query row. It needs no extra pass over the keys, so any Pick rule composes with any Pack recipe. It also runs during decoding, where a decode step is a single query row attending to the cached keys.

The rule we use is BLASST's ([Yuan et al., 2026](https://arxiv.org/abs/2512.12087)). It keeps a tile only if some row comes close to its running maximum:

$$\text{keep the tile} \iff \max_{r}\ \big(\tilde m_r - u_r\big) \ \ge\ \log \lambda , \qquad 0<\lambda<1 ,$$

where $\tilde m_r$ is row $r$'s largest score in the tile. Otherwise the kernel skips the exponentials and the product with the values for that tile. Every key in a skipped tile scores at least $\log(1/\lambda)$ below the best score already seen, so its softmax weight would have been below $\lambda$. BLASST uses this test inside the trained window; we apply it beyond the window, to the scores *under the Pack map*.

Below is a demonstration of how Pick operates for one query row, running tile by tile, after the local window has been computed in full.

<div class="widget" data-widget="pick"></div>

The first far tile, the attention sink, has a high score; it is always kept and sets a high bar early. Tiles holding real evidence stand well above the bar. Most of the rest fall below it and are skipped, which drops only a little attention mass.

**Sparsity is a knob.** As in BLASST, we set $\lambda = a/L$ and calibrate $a$ for each task and length to hit a target fraction of skipped tiles. Hitting a sparsity needs no labels, only the prompts.

**Where the speedup comes from.** The skip test reads each tile's scores, so $QK^\top$ is computed for every tile, and each skipped tile saves the exponentials and the product with $V$. At 50% sparsity the speedup is about 1.1–1.2×, and it grows with both sparsity and context length.

### A more efficient Pick means lower latency

BLASST's rule is one choice of Pick. Any sparse attention rule that decides inside the FlashAttention loop, needs no extra pass over the keys, and keeps only a fixed-size state is a valid Pick, and it works with any Pack recipe.

BLASST needs a tile's scores before it can skip it, so it still computes $QK^\top$ for every tile. A more efficient Pick, one that rejects a tile from a cheaper signal before computing its scores, would save that cost too and lower latency further, with no change to Pack.

## Why skipping makes the model more accurate!!

Our hypothesis is that sparsity partly undoes the crowding of keys past the training window. Pack keeps every distance in range, but squeezes many more keys into that range than the model ever saw, which flattens attention. Skipping the keys that carry negligible attention mass brings each query's attention distribution closer to what the model saw in training.

To test this we need a ground truth, and beyond the window there is none. So we **simulate an extension inside the window**: we pretend Qwen3-8B, trained on $W =$ 32K, was trained on only $W/G$ tokens, where $G$ is the extension factor (the group size in Jet-Long's map). A 32K-token input is then $G$ times longer than this pretend window, yet still inside the real one, so dense attention at its true positions gives the model's own output as a reference. We run Jet-Long's Pack map, built for the pretend window, on the same input, with and without Pick, and measure the relative $\ell_2$ error of each attention output against that reference. Pick lowers the relative error from 0.156 to 0.122 when simulating a 2× extension, and from 0.241 to 0.216 at 4×. Sparsity moves the extended attention toward what the model computes inside its trained window.

**LogN scaling complements Pick on the same problem.** It sharpens the attention of queries beyond the window by scaling each query in proportion to the log of its position ([Bai et al., 2023](https://arxiv.org/abs/2309.16609); [Nakanishi, 2025](https://arxiv.org/abs/2501.19399)):

$$q_i \leftarrow \tau(i)\, q_i, \qquad \tau(i) = \max\!\left(1,\ \frac{\log(i+1)}{\log W}\right).$$

Inside the window $\tau = 1$, so the model is unchanged there. Because $\tau$ depends only on the query's position, it is applied before the kernel and leaves both Pack and Pick intact. The two add up: on Qwen3-8B at 128K, LogN lifts the Jet-Long map from 70.00 to 75.32 on RULER, and Pick on top of both reaches 78.88.

## Strong Empirical Performance of PickPack

Any Pick works with any Pack, so we test the two choices one at a time: first different Packs with BLASST as the Pick, then different Picks with Jet-Long as the Pack. After that, we run the best pair against the recipes that released models ship with, up to four million tokens.

### Choosing the Pack

We extend Qwen3-8B, trained on 32K tokens, to 64K and 128K. RULER ([Hsieh et al., 2024](https://arxiv.org/abs/2404.06654)) is the average accuracy over its 13 tasks, and PPL is the perplexity on PG19 books ([Rae et al., 2019](https://arxiv.org/abs/1911.05507)).

<div class="results">
<p class="t">Different Packs, with BLASST as the Pick</p>
<table>
<thead>
<tr class="g"><th></th><th colspan="2">64K</th><th colspan="2">128K</th></tr>
<tr><th>Method</th><th>RULER ↑</th><th>PPL ↓</th><th>RULER ↑</th><th>PPL ↓</th></tr>
</thead>
<tbody>
<tr class="top"><td><span class="m">Pack</span><sub>DCA</sub></td><td>69.42</td><td>8.70</td><td>64.47</td><td>8.65</td></tr>
<tr class="sub"><td><span class="m">Pick</span><sub>BL</sub> ∘ <span class="m">Pack</span><sub>DCA</sub></td><td>69.29 <span class="d">(−0.13)</span></td><td>8.71</td><td>64.43 <span class="d">(−0.04)</span></td><td>8.66</td></tr>
<tr class="sub"><td><span class="m">Pick</span><sub>BL</sub> ∘ <span class="m">Pack</span><sub>DCA</sub> + LogN</td><td>69.52 <span class="d">(+0.10)</span></td><td>8.71</td><td>62.98 <span class="d">(−1.49)</span></td><td>8.65</td></tr>
<tr class="top"><td><span class="m">Pack</span><sub>TR</sub></td><td>77.82</td><td>8.75</td><td>65.71</td><td>8.87</td></tr>
<tr class="sub"><td><span class="m">Pick</span><sub>BL</sub> ∘ <span class="m">Pack</span><sub>TR</sub></td><td>78.03 <span class="d">(+0.21)</span></td><td>8.74</td><td>67.17 <span class="d">(+1.46)</span></td><td>8.88</td></tr>
<tr class="sub"><td><span class="m">Pick</span><sub>BL</sub> ∘ <span class="m">Pack</span><sub>TR</sub> + LogN</td><td>75.79 <span class="d">(−2.03)</span></td><td>8.67</td><td>66.17 <span class="d">(+0.46)</span></td><td>8.59</td></tr>
<tr class="top"><td><span class="m">Pack</span><sub>JL</sub></td><td>84.17</td><td>8.63</td><td>70.00</td><td>8.54</td></tr>
<tr class="sub"><td><span class="m">Pick</span><sub>BL</sub> ∘ <span class="m">Pack</span><sub>JL</sub></td><td>84.71 <span class="d">(+0.54)</span></td><td>8.63</td><td>72.05 <span class="d">(+2.05)</span></td><td>8.53</td></tr>
<tr class="sub best"><td><span class="m">Pick</span><sub>BL</sub> ∘ <span class="m">Pack</span><sub>JL</sub> + LogN</td><td><b>85.77</b> <span class="d">(+1.60)</span></td><td>8.65</td><td><b>78.88</b> <span class="d">(+8.88)</span></td><td>8.56</td></tr>
</tbody>
</table>
<p class="n">JL: Jet-Long. TR: TightRoPE, our three-region map. In parentheses: the change from the same Pack run dense.</p>
</div>

Jet-Long is the most accurate Pack at both lengths, with and without Pick. Pick makes Jet-Long and TightRoPE more accurate and leaves DCA within 0.13 points. With LogN on top, Jet-Long and BLASST give the best result at both lengths.

### Choosing the Pick

Now the Pack is always Jet-Long, and we change the Pick. We compare three: BLASST, InstaGen and SpargeAttention. BLASST is the rule described above, and we explain the other two below:

- **InstaGen** ([Oj et al., 2026](https://arxiv.org/abs/2611.08610)) groups the keys into clusters and computes the best clusters in full. It estimates the rest from a weighted sample of keys (importance) or, in the centroid variant, from the average of each cluster.
- **SpargeAttention** ([Zhang et al., 2025](https://arxiv.org/abs/2502.18137)) compares the average query and the average key of each tile. It keeps the best 50% of the tiles (top-k).

All of them skip about half of the far attention.

<div class="results">
<p class="t">Different Picks, with Jet-Long as the Pack</p>
<table>
<thead>
<tr class="g"><th></th><th colspan="2">64K</th><th colspan="2">128K</th></tr>
<tr><th>Method</th><th>RULER ↑</th><th>PPL ↓</th><th>RULER ↑</th><th>PPL ↓</th></tr>
</thead>
<tbody>
<tr><td><span class="m">Pack</span><sub>JL</sub></td><td>83.35</td><td><b>8.63</b></td><td>69.76</td><td>8.54</td></tr>
<tr class="top"><td><span class="m">Pick</span><sub>BL</sub> ∘ <span class="m">Pack</span><sub>JL</sub></td><td>84.71 <span class="d">(+1.36)</span></td><td><b>8.63</b></td><td>72.05 <span class="d">(+2.29)</span></td><td><b>8.53</b></td></tr>
<tr class="best"><td><span class="m">Pick</span><sub>BL</sub> ∘ <span class="m">Pack</span><sub>JL</sub> + LogN</td><td><b>85.77</b> <span class="d">(+2.42)</span></td><td>8.65</td><td><b>78.88</b> <span class="d">(+9.12)</span></td><td>8.56</td></tr>
<tr class="top"><td><span class="m">Pick</span><sub>IG</sub> <span class="d">(importance)</span> ∘ <span class="m">Pack</span><sub>JL</sub></td><td>82.02 <span class="d">(−1.33)</span></td><td>8.67</td><td>69.47 <span class="d">(−0.29)</span></td><td>8.59</td></tr>
<tr><td><span class="m">Pick</span><sub>IG</sub> <span class="d">(importance)</span> ∘ <span class="m">Pack</span><sub>JL</sub> + LogN</td><td>83.31 <span class="d">(−0.04)</span></td><td>8.67</td><td>73.61 <span class="d">(+3.85)</span></td><td>8.57</td></tr>
<tr><td><span class="m">Pick</span><sub>IG</sub> <span class="d">(centroid)</span> ∘ <span class="m">Pack</span><sub>JL</sub></td><td>80.13 <span class="d">(−3.22)</span></td><td>8.71</td><td>68.60 <span class="d">(−1.16)</span></td><td>8.62</td></tr>
<tr><td><span class="m">Pick</span><sub>IG</sub> <span class="d">(centroid)</span> ∘ <span class="m">Pack</span><sub>JL</sub> + LogN</td><td>81.92 <span class="d">(−1.43)</span></td><td>8.70</td><td>73.38 <span class="d">(+3.62)</span></td><td>8.56</td></tr>
<tr class="top"><td><span class="m">Pick</span><sub>SA</sub> <span class="d">(top-k 50%)</span> ∘ <span class="m">Pack</span><sub>JL</sub></td><td>82.46 <span class="d">(−0.89)</span></td><td>8.66</td><td>69.61 <span class="d">(−0.15)</span></td><td>8.56</td></tr>
<tr><td><span class="m">Pick</span><sub>SA</sub> <span class="d">(top-k 50%)</span> ∘ <span class="m">Pack</span><sub>JL</sub> + LogN</td><td>83.78 <span class="d">(+0.43)</span></td><td>8.67</td><td>76.80 <span class="d">(+7.04)</span></td><td>8.56</td></tr>
</tbody>
</table>
<p class="n">BL: BLASST. IG: InstaGen. SA: SpargeAttention. In parentheses: the change from the first row.</p>
</div>

All Picks stay at about the level of Pack, while skipping about half of the far attention. With LogN scaling, every Pick rises above Pack at 128K, by 3.6 to 9.1 points. Among them, BLASST is the best at both lengths, with and without LogN.

We therefore recommend **Jet-Long as the Pack and BLASST as the Pick**, with LogN scaling. The results below all use this pair.

### Against the recipes models ship with

Released long-context models come with their own extension recipe, YaRN or DCA, run with dense attention. We replace it with Jet-Long, BLASST and LogN, without any training.

<div class="results">
<p class="t">PickPack against the recipe each model ships with</p>
<table class="models">
<thead>
<tr><th>Model (window)</th><th class="l">Recipe</th><th class="l">Benchmark</th><th>Length</th><th>Released</th><th>PickPack</th><th>Speedup</th></tr>
</thead>
<tbody>
<tr><td>Qwen2.5-7B-Instruct <span class="d">(32K)</span></td><td>YaRN ×4</td><td>RULER needles</td><td>128K</td><td>81.7</td><td><b>89.7</b></td><td>1.03×</td></tr>
<tr><td></td><td></td><td></td><td>256K</td><td>61.3</td><td><b>72.3</b></td><td>1.12×</td></tr>
<tr class="top"><td>Qwen2.5-7B-Instruct-1M <span class="d">(256K)</span></td><td>DCA</td><td>RULER needles</td><td>512K</td><td>86.7</td><td><b>87.7</b></td><td>1.17×</td></tr>
<tr><td></td><td></td><td></td><td>1M</td><td>75.7</td><td><b>83.3</b></td><td>1.17×</td></tr>
<tr class="top"><td>Qwen3.5-4B <span class="d">(256K)</span></td><td>YaRN ×4</td><td>LOFT</td><td>1M</td><td>21.8</td><td><b>29.8</b></td><td>1.17×</td></tr>
<tr><td>Qwen3.5-9B <span class="d">(256K)</span></td><td>YaRN ×4</td><td>LOFT</td><td>1M</td><td>28.2</td><td><b>37.2</b></td><td>1.09×</td></tr>
<tr><td>Qwen3.5-27B <span class="d">(256K)</span></td><td>YaRN ×4</td><td>LOFT</td><td>1M</td><td>43.4</td><td><b>49.8</b></td><td>1.20×</td></tr>
<tr class="top"><td>Qwen3.8-27B <span class="d">(256K)</span></td><td>YaRN ×4</td><td>QAMPARI</td><td>1M</td><td>22.0</td><td><b>29.0</b></td><td>1.19×</td></tr>
</tbody>
</table>
<p class="n">PickPack is <span class="m">Pick</span><sub>BL</sub> ∘ <span class="m">Pack</span><sub>JL</sub> + LogN. The released recipes run dense attention. RULER needles is the mean of passkey, multi-query and multi-value retrieval; LOFT is the mean of five datasets (subspan exact match). Speedup is per query over dense attention, on an H100.</p>
</div>

PickPack is more accurate on every model, by 1.0 to 11.0 points, and up to 1.2× faster. That includes models trained on 256K tokens, and Qwen3.5, which mixes linear-attention and softmax-attention layers.

### From one to four million tokens

How far does this go? We extend Qwen3.5-9B, trained on 256K tokens, to one, two and four million, and compare with YaRN, the recipe it ships with.

<div class="results">
<p class="t">Qwen3.5-9B (256K window) at 4, 8 and 16 times its window</p>
<table class="million">
<thead>
<tr class="g"><th></th><th colspan="4">1M</th><th colspan="4">2M</th><th colspan="2">4M</th></tr>
<tr><th>Method</th><th>Needles</th><th>MQ+MV</th><th>QAMPARI</th><th>Speedup</th><th>Needles</th><th>MQ+MV</th><th>QAMPARI</th><th>Speedup</th><th>QAMPARI</th><th>Speedup</th></tr>
</thead>
<tbody>
<tr><td>YaRN</td><td>70.8</td><td>56.3</td><td>45.8</td><td></td><td>58.3</td><td>37.5</td><td>36.0</td><td></td><td>22.4</td><td></td></tr>
<tr class="best"><td><span class="m">Pick</span><sub>BL</sub> ∘ <span class="m">Pack</span><sub>JL</sub></td><td><b>72.9</b></td><td><b>59.4</b></td><td><b>49.6</b></td><td>1.09×</td><td><b>75.0</b></td><td><b>62.5</b></td><td><b>48.0</b></td><td>1.20×</td><td><b>34.0</b></td><td>1.22×</td></tr>
</tbody>
</table>
<p class="n">Needles is the mean of passkey, multi-query and multi-value retrieval on RULER; MQ+MV is the mean of the last two. QAMPARI is LOFT's answer coverage over 50 queries. Speedup is per query over dense attention, on H200 GPUs.</p>
</div>

PickPack's lead over YaRN grows with the context. On needle retrieval it goes from 2.1 points at 1M to 16.7 at 2M, and on QAMPARI from 3.8 points at 1M to 11.6 at 4M. The speedup grows too, from 1.09× to 1.22×.

The [paper](https://arxiv.org/abs/2612.01902) has the rest of the results: other model sizes, the effect of sparsity, decoding speed, and comparisons with other methods that select and remap tokens.

 
## How to run PickPack

PickPack is a plugin for [vLLM](https://github.com/vllm-project/vllm). Install it on a Linux machine with an NVIDIA GPU:

```bash
pip install git+https://github.com/skylight-org/PickPack@release
```

This serves Qwen3-8B, trained on 32K tokens, at 128K, with Jet-Long, BLASST and LogN:

```bash
pickpack serve Qwen/Qwen3-8B --max-model-len 131072
```

It is an ordinary vLLM server, so any OpenAI-compatible client works with it. To answer a single prompt from a file:

```bash
pickpack generate Qwen/Qwen3-8B --max-model-len 131072 --chat --prompt-file long.txt
```

**Choose the Pick and the Pack** by adding flags to either command:

```bash
--pick blasst --sparsity 0.5         # the default
--pick spargeattn --keep-tiles 0.5
--pick instagen --density 0.5
--pick none                          # the Pack alone, with dense attention

--pack jetlong                       # the default
--pack tightrope
--pack dca
--pack yarn

--no-logn                            # without LogN scaling
```

**Use another model.** BLASST needs one threshold for each model and length. We ship them for Qwen3 at 64K and 128K, and for Qwen3.5-9B at 512K. For any other model, find it from a few long prompts, without labels:

```bash
pickpack calibrate MODEL --max-model-len 131072 --sparsity 0.5 --prompts prompts.jsonl
```

The broader point that PickPack makes is that sparsity is not only an efficiency hammer but also a quality hammer for long context. While PickPack improves out of context 


**Paper:** [arXiv:2612.01902](https://arxiv.org/abs/2612.01902) · **Code:** [github.com/skylight-org/PickPack](https://github.com/skylight-org/PickPack/tree/release)

```bibtex
@article{agrawal2026pickpack,
  title   = {PickPack: Scaling Context Extension to Millions of Tokens with Sparse Attention},
  author  = {Agrawal, Kumar Krishna and Thaker, Vihaan and Ranjan, Keshaw and Dixit, Prithvi and Desai, Aditya},
  journal = {arXiv preprint arXiv:2612.01902},
  year    = {2026}
}
```
