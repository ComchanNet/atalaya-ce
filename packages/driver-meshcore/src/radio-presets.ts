/** The radio settings MeshCore's networks use. A radio hears only those with the same ones. */
export interface RadioPreset {
  id: string;
  label: string;
  freqMHz: number;
  bwKHz: number;
  sf: number;
  cr: number;
}

export const RADIO_PRESETS: readonly RadioPreset[] = [
  { id: "us", label: "USA and Canada", freqMHz: 910.525, bwKHz: 62.5, sf: 7, cr: 5 },
  { id: "eu", label: "Europe and UK", freqMHz: 869.618, bwKHz: 62.5, sf: 8, cr: 5 },
];
