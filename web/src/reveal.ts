// Fades each .reveal block in the first time it scrolls into view. CSS keeps them visible under reduced motion.
const els = document.querySelectorAll<HTMLElement>('.reveal');
if (!('IntersectionObserver' in window)) els.forEach((e) => e.classList.add('in'));
else {
  const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }), { rootMargin: '0px 0px -8% 0px' });
  els.forEach((e) => io.observe(e));
}
