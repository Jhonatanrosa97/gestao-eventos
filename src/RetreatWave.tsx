import { useEffect, useRef } from 'react';

const loopDuration = 14000;
const turn = 2 * Math.PI;
const reducedMotion = '(prefers-reduced-motion: reduce)';

function drawWave(context: CanvasRenderingContext2D, width: number, height: number, elapsed: number) {
  const phase = turn * elapsed / loopDuration;
  const samples = width < 540 ? 96 : 144;
  const layers = width < 540 ? 28 : 40;
  // The bands drift apart and resolve into a single sweeping ridge each cycle.
  const dispersion = (1 - Math.cos(phase)) / 2;
  context.clearRect(0, 0, width, height);
  const ink = context.createLinearGradient(0, 0, width, height * .3);
  ink.addColorStop(0, '#5da1a2');
  ink.addColorStop(.42, '#91dfe2');
  ink.addColorStop(.67, '#f4e7cd');
  ink.addColorStop(.84, '#efa03f');
  ink.addColorStop(1, '#f76508');
  context.strokeStyle = ink;

  for (let layer = 0; layer < layers; layer++) {
    const depth = layer / (layers - 1);
    const offset = depth - .5;
    const crest = .52 + .12 * Math.sin(phase) + offset * .22;
    context.beginPath();
    for (let i = 0; i <= samples; i++) {
      const x = i / samples;
      const distance = (x - crest) / .19;
      const envelope = Math.exp(-distance * distance);
      const ridge = Math.cos(distance * 2.5 + offset * dispersion * 3.2);
      const echo = Math.sin(x * turn * 3 - phase + depth * 4);
      const y = .62 + offset * .37 - .32 * envelope * ridge
        + .045 * dispersion * echo - .12 * x;
      if (i === 0) context.moveTo(0, y * height);
      else context.lineTo(x * width, y * height);
    }
    context.globalAlpha = .4 + .5 * depth;
    context.lineWidth = layer === layers - 1 ? 1.6 : 1;
    context.stroke();
  }
  context.globalAlpha = 1;
}

export function RetreatWave({paused,onToggle}:{paused:boolean;onToggle:()=>void}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const elapsed = useRef(loopDuration * 0.4);

  useEffect(() => {
    const surface = canvas.current;
    const drawing = surface?.getContext('2d');
    if (!surface || !drawing) return;

    const motion = matchMedia(reducedMotion);
    let width = 0;
    let height = 0;
    let frame = 0;
    let previous: number | undefined;
    let visible = !('IntersectionObserver' in window);

    const paint = () => drawWave(drawing, width, height, elapsed.current);

    const resize = () => {
      const bounds = surface.getBoundingClientRect();
      width = bounds.width;
      height = bounds.height;
      const density = Math.min(window.devicePixelRatio || 1, 2);
      surface.width = Math.round(width * density);
      surface.height = Math.round(height * density);
      drawing.setTransform(density, 0, 0, density, 0, 0);
      paint();
    };

    const animate = (time: number) => {
      if (previous === undefined) previous = time;
      const delta = time - previous;
      if (delta >= 1000 / 30) {
        elapsed.current = (elapsed.current + delta) % loopDuration;
        previous = time;
        paint();
      }
      frame = requestAnimationFrame(animate);
    };

    const syncPlayback = () => {
      cancelAnimationFrame(frame);
      previous = undefined;
      if (visible && !document.hidden && !motion.matches && !paused) {
        frame = requestAnimationFrame(animate);
      }
    };

    const intersection = 'IntersectionObserver' in window
      ? new IntersectionObserver(([entry]) => {
          visible = entry.isIntersecting;
          syncPlayback();
        })
      : null;
    const size = new ResizeObserver(resize);

    resize();
    size.observe(surface);
    intersection?.observe(surface);
    document.addEventListener('visibilitychange', syncPlayback);
    motion.addEventListener('change', syncPlayback);
    syncPlayback();

    return () => {
      cancelAnimationFrame(frame);
      size.disconnect();
      intersection?.disconnect();
      document.removeEventListener('visibilitychange', syncPlayback);
      motion.removeEventListener('change', syncPlayback);
    };
  }, [paused]);

  return <div className="retreat__signal-panel">
    <canvas className="retreat__wave" ref={canvas} aria-hidden="true" />
    <div className="retreat__signal-controls">
      <span>João 10:27</span>
      <button type="button" className="retreat__motion-button" onClick={onToggle}>
        {paused ? 'Retomar animação' : 'Pausar animação'}
      </button>
    </div>
  </div>;
}
