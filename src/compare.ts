import { PALETTE, VIEW } from './runtime/constants.ts';
import { MascotRuntime } from './runtime/runtime.ts';

const params = new URLSearchParams(location.search);
const themeParam = params.get('theme');
const themes: ('light' | 'dark')[] = themeParam === 'light' ? ['light'] : themeParam === 'dark' ? ['dark'] : ['light', 'dark'];
const widths = (params.get('widths') ?? '80,110,160,256').split(',').map((w) => Number(w)).filter((w) => w > 0);
const freeze = params.get('freeze') !== '0';
const quality = params.get('quality') === 'baseline' ? 'baseline' : 'optimized';

const sheet = document.getElementById('sheet') as HTMLElement;

interface CompareGlobal {
  ready: boolean;
  runtimes: MascotRuntime[];
  results: { theme: string; width: number; mode: string; buffer: string; fallbackReason: string | null }[];
}
const compareGlobal: CompareGlobal = { ready: false, runtimes: [], results: [] };
(window as unknown as { __lunesCompare?: CompareGlobal }).__lunesCompare = compareGlobal;

async function build(): Promise<void> {
  for (const theme of themes) {
    const band = document.createElement('section');
    band.className = `band band--${theme}`;
    band.dataset.theme = theme;
    const title = document.createElement('div');
    title.className = 'band__title';
    title.textContent = `${theme} · ${PALETTE[theme].background}`;
    const cells = document.createElement('div');
    cells.className = 'band__cells';
    band.append(title, cells);
    sheet.appendChild(band);

    for (const width of widths) {
      const cell = document.createElement('div');
      cell.className = 'band__cell';
      const stage = document.createElement('div');
      stage.className = 'band__stage';
      stage.style.minWidth = `${Math.ceil(width / VIEW.neutralVisibleFraction) + 4}px`;
      stage.style.minHeight = `${Math.ceil(width / VIEW.neutralVisibleFraction) + 4}px`;
      const label = document.createElement('div');
      label.className = 'band__label';
      label.textContent = `${width} px visible`;
      cell.append(stage, label);
      cells.appendChild(cell);

      const runtime = new MascotRuntime({
        container: stage,
        baseUrl: './assets',
        visibleWidth: width,
        interactive: false,
        decorative: true,
        theme,
        quality,
        antialias: quality === 'baseline',
      });
      compareGlobal.runtimes.push(runtime);
      await runtime.mount();
      if (freeze) runtime.pause();
      compareGlobal.results.push({
        theme,
        width,
        mode: runtime.getMode(),
        buffer: runtime.root.dataset.buffer ?? '',
        fallbackReason: runtime.getFallbackReason(),
      });
    }
  }
  compareGlobal.ready = true;
  document.documentElement.dataset.ready = 'true';
}

void build();
