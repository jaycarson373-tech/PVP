// Background: two fields of particles drifting at each other, aqua rising, pink falling.
const c = document.getElementById('field') as HTMLCanvasElement;
const g = c.getContext('2d')!;
const dpr = Math.min(window.devicePixelRatio || 1, 2);
let w = 0, h = 0;
type P = { x: number; y: number; v: number; up: boolean; r: number };
let ps: P[] = [];
function size() {
  w = c.clientWidth; h = c.clientHeight; c.width = w * dpr; c.height = h * dpr; g.setTransform(dpr, 0, 0, dpr, 0, 0);
  ps = Array.from({ length: Math.min(140, Math.floor((w * h) / 9000)) }, (_, i) => ({ x: Math.random() * w, y: Math.random() * h, v: 0.15 + Math.random() * 0.5, up: i % 2 === 0, r: 0.6 + Math.random() * 1.6 }));
}
size();
addEventListener('resize', size);
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
function frame() {
  g.clearRect(0, 0, w, h);
  for (const p of ps) {
    p.y += p.up ? -p.v : p.v;
    if (p.y < -10) p.y = h + 10; if (p.y > h + 10) p.y = -10;
    g.beginPath();
    g.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    g.fillStyle = p.up ? 'rgba(111,243,230,.45)' : 'rgba(255,158,216,.4)';
    g.fill();
  }
  if (!still) requestAnimationFrame(frame);
}
frame();
