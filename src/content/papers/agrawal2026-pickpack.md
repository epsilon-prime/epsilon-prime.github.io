---
title: "PickPack: Scaling Context Extension to Millions of Tokens with Sparse Attention"
authors:
  - "Kumar Krishna Agrawal"
  - "Vihaan Thaker"
  - "Keshaw Ranjan"
  - "Prithvi Dixit"
  - "Aditya Desai"
venue: "ICLR 2027"
year: 2026
date: 2026-12-01
scholarOrder: 1
abstract: "Due to a growing range of applications, long-context processing and long-form generation with AI are becoming increasingly common, particularly with the transition to agentic workloads. Agents are long-lived, continuously produce and consume streams of tokens, and base their subsequent responses on their entire interaction history; multi-agent systems can further amplify this token volume. Models capable of processing long contexts are therefore increasingly necessary, but training with larger context windows is expensive, so most models are trained with windows of 32K to 256K tokens. Application demands can extend to millions of tokens, which creates a need for training-free context extension. Training-free context extension presents two key challenges: (1) out-of-distribution context embeddings, where unseen context lengths can shift attention distributions away from those seen during training, and (2) computational complexity, since attention's quadratic cost makes processing millions of tokens expensive. We propose PickPack, which addresses both challenges with two composable operators in a single FlashAttention pass: Pack maps every query-key pair to a relative position inside the trained window, and Pick uses the pre-softmax logits to dynamically decide which key blocks to skip."
pdfUrl: https://arxiv.org/abs/2612.01902
projects: [epsilon-engine, epsilon-edge]
demos: []
posts: [pickpack]
---

Accepted at ICLR 2027. [OpenReview](https://openreview.net/forum?id=Mgk5lTKXSn).
