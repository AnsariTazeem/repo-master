import type { Graph3dNode, NodeStatus } from './graph-3d.ts';
import { spatialInk } from './map-spatial-material.ts';

type Theme = keyof typeof spatialInk;
type Tone = Readonly<{ folder: string; file: string; label: string; mutedFolder: string; mutedFile: string }>;
type Family = Readonly<Record<Theme, Tone>>;

// These inks indicate top-level folder membership, never change or impact.
// Loose files at the repository root have a separate, neutral family.
const accents = [
  ['#355d8b', '#71aff6'], // denim
  ['#226667', '#5ac4cc'], // sea glass
  ['#605b8f', '#b29bed'], // iris
  ['#53633f', '#adc780'], // lichen
  ['#745568', '#d696bc'], // heather
  ['#675b4c', '#d5b69a'], // sandstone
] as const;
const rootAccent = ['#4e5c65', '#aabaca'] as const;

function blend(from: string, to: string, amount: number): string {
  const channels = [1, 3, 5].map(offset => {
    const a = Number.parseInt(from.slice(offset, offset + 2), 16);
    const b = Number.parseInt(to.slice(offset, offset + 2), 16);
    return Math.round(a + (b - a) * amount).toString(16).padStart(2, '0');
  });
  return '#' + channels.join('');
}

function tones(accent: string, theme: Theme): Tone {
  const paper = theme === 'light';
  // Files stay quieter than their parent diamonds without washing a whole
  // dark repository into one gray. Keep the established paper mix intact.
  const file = blend(accent, paper ? '#899092' : '#647489', paper ? 0.52 : 0.36);
  return {
    folder: accent,
    file,
    label: blend(accent, paper ? '#283138' : '#e3e6e6', 0.18),
    mutedFolder: blend(accent, paper ? '#818987' : '#697b82', 0.43),
    mutedFile: blend(file, paper ? '#838b89' : '#75828a', 0.46),
  };
}

const makeFamily = ([light, dark]: readonly [string, string]): Family => ({
  light: tones(light, 'light'),
  dark: tones(dark, 'dark'),
});
const families = accents.map(makeFamily);
const root = makeFamily(rootAccent);

function preferredSlot(name: string): number {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 16777619);
  return ((hash ^ (hash >>> 16)) >>> 0) % families.length;
}

/**
 * Use the complete mapped inventory, not the currently visible nodes. The same
 * folders then keep their inks across filtering, PR flags, arrangement and
 * theme. Use each family once before repeating; captions disambiguate repeats.
 */
export function assignFolderFamilies(names: readonly string[]): ReadonlyMap<string, number> {
  const result = new Map<string, number>([['', -1]]);
  const usage = Array<number>(families.length).fill(0);
  for (const name of [...new Set(names)].filter(Boolean).sort()) {
    const leastUsed = Math.min(...usage);
    let slot = preferredSlot(name);
    while (usage[slot] !== leastUsed) slot = (slot + 1) % families.length;
    usage[slot]++;
    result.set(name, slot);
  }
  return result;
}

export function folderInk(theme: Theme, family: number | undefined): Tone {
  return (families[family ?? -1] ?? root)[theme];
}

export function folderNodeInk(
  theme: Theme,
  family: number | undefined,
  kind: Graph3dNode['kind'],
  status: NodeStatus,
  muted: boolean,
): string {
  if (kind === 'file' && status !== 'other') {
    const marks = muted ? spatialInk[theme].muted : spatialInk[theme];
    return marks[status];
  }
  const tone = folderInk(theme, family);
  if (kind === 'directory') return muted ? tone.mutedFolder : tone.folder;
  return muted ? tone.mutedFile : tone.file;
}
