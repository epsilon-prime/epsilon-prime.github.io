// Render post.md: protect $...$ / $$...$$ from Markdown, render it, then typeset the math with KaTeX and mount the figures.
(async function () {
  const base = '/writing/pickpack/';
  const target = document.getElementById('post');
  const response = await fetch(base + 'post.md', { cache: 'no-cache' });
  if (!response.ok) { target.innerHTML = '<p class="loading">Could not load the post.</p>'; return; }
  let src = (await response.text()).replaceAll('src="assets/', 'src="' + base + 'assets/');
  const math = [];
  const keep = (tex, display) => { math.push({ tex, display }); return 'MATHTOKEN' + (math.length - 1) + 'END'; };
  src = src.replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => '\n\n' + keep(t, true) + '\n\n')
           .replace(/(^|[^\\$])\$([^\n$]+?)\$/g, (_, pre, t) => pre + keep(t, false));
  let html = marked.parse(src, { gfm: true });
  html = html.replace(/(<p>)?MATHTOKEN(\d+)END(<\/p>)?/g, (m, p1, i, p2) => {
    const { tex, display } = math[+i];
    const out = katex.renderToString(tex, { displayMode: display, throwOnError: false });
    return display ? out : (p1 || '') + out + (p2 || '');
  });
  target.innerHTML = html;
  const words = target.textContent.trim().split(/\s+/).length;
  document.getElementById('readtime').textContent = Math.max(1, Math.round(words / 230)) + ' min read';
  window.PickPackWidgets.mountAll(target);
  // the site's light/dark switch
  new MutationObserver(window.PickPackWidgets.redraw).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();
