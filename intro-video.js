(() => {
  const intro = document.getElementById('ptIntro');
  if (!intro) return;
  const slides = Array.from(intro.querySelectorAll('[data-intro-slide]'));
  const dots = Array.from(intro.querySelectorAll('[data-intro-index]'));
  const video = document.getElementById('ptVideo');
  let current = 0;

  function show(index) {
    current = (index + slides.length) % slides.length;
    slides.forEach((slide, i) => { slide.hidden = i !== current; });
    dots.forEach((dot, i) => {
      dot.setAttribute('aria-current', i === current ? 'true' : 'false');
    });
    if (current !== 0) {
      video.replaceChildren();
      return;
    }
    if (video.querySelector('iframe')) return;
    const player = document.createElement('iframe');
    player.title = '華都更｜要讓都更真正動起來';
    player.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
    player.allowFullscreen = true;
    player.referrerPolicy = 'strict-origin-when-cross-origin';
    player.src = 'https://www.youtube.com/embed/h_OW0u4A59k?autoplay=1&mute=1&playsinline=1&rel=0';
    video.replaceChildren(player);
  }

  intro.querySelectorAll('[data-intro-step]').forEach(button => {
    button.addEventListener('click', () => show(current + Number(button.dataset.introStep)));
  });
  dots.forEach((button, i) => button.addEventListener('click', () => show(i)));
  show(0);
})();
