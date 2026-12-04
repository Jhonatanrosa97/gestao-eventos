import { useEffect, useRef } from 'react';

const loopDuration = 6000;
const turn = 2 * Math.PI;
const reducedMotion = '(prefers-reduced-motion: reduce)';

function drawWave(context: CanvasRenderingContext2D, width: number, height: number, elapsed: number) {
  const phase = turn * elapsed / loopDuration;
  const samples = width < 800 ? 121 : 261;
  context.clearRect(0, 0, width, height);

  const traces = [
    { color: 'rgba(247, 101, 8, .7)', weight: 1, amplitude: 0.24, offset: 1.5, band: 0.57 },
    { color: 'rgba(145, 223, 226, .4)', weight: 1, amplitude: 0.32, offset: 0.65, band: 0.51 },
    { color: '#91dfe2', weight: 1.6, amplitude: 0.42, offset: 0, band: 0.47 },
  ];

  for (const trace of traces) {
    context.beginPath();
    for (let index = 0; index < samples; index++) {
      const position = index / (samples - 1);
      const orbit = phase - turn * position + trace.offset;
      const envelope = 0.15 + 0.85 * Math.pow(0.5 + 0.5 * Math.cos(orbit), 5);
      const ripple = Math.sin(32 * Math.PI * position - phase * 2 + trace.offset);
      const y = height * (trace.band + trace.amplitude * ripple * envelope);
      const x = position * width;
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    }
    context.lineWidth = trace.weight;
    context.strokeStyle = trace.color;
    context.stroke();
  }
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
      if (previous !== undefined) elapsed.current = (elapsed.current + time - previous) % loopDuration;
      previous = time;
      paint();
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

  return <>
    <canvas className="retreat__wave" ref={canvas} aria-hidden="true" />
    <button type="button" className="retreat__motion-button" onClick={onToggle}>
      {paused ? 'Retomar animação' : 'Pausar animação'}
    </button>
  </>;
}
