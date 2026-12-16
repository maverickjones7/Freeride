import type { PhysicsTuning, WeatherMode } from './types';
import { WEATHER_PRESETS } from './weather';

export type BikeClassId = 'DH' | 'ENDURO' | 'SLOPESTYLE';
export type SuspensionPresetId = 'PLUSH' | 'BALANCED' | 'FIRM';
export type ColorwayId = 'SUNBREAK' | 'GLACIER' | 'SUMMIT' | 'CARBON' | 'CRIMSON';

export interface BikeClassPreset {
  id: BikeClassId;
  label: string;
  subtitle: string;
  speedMul: number;
  pedalMul: number;
  hopMul: number;
  airSpinMul: number;
  gripMul: number;
}

export interface SuspensionPreset {
  id: SuspensionPresetId;
  label: string;
  subtitle: string;
  springMul: number;
  dampMul: number;
  gripMul: number;
  hopMul: number;
  rollDragMul: number;
}

export interface ColorwayPreset {
  id: ColorwayId;
  label: string;
  frameHex: number;
  jerseyHex: number;
  accentHex: number;
  swatchCss: string;
}

export interface GarageTuningState {
  bikeClass: BikeClassId;
  suspension: SuspensionPresetId;
  colorway: ColorwayId;
}

export const BIKE_CLASS_PRESETS: Record<BikeClassId, BikeClassPreset> = {
  DH: {
    id: 'DH',
    label: 'DH PRO',
    subtitle: 'HIGH-SPEED STABILITY',
    speedMul: 1.04,
    pedalMul: 0.96,
    hopMul: 0.98,
    airSpinMul: 0.96,
    gripMul: 1.06,
  },
  ENDURO: {
    id: 'ENDURO',
    label: 'ENDURO',
    subtitle: 'ALL-MOUNTAIN CLIMB & FLOW',
    speedMul: 1.0,
    pedalMul: 1.14,
    hopMul: 1.04,
    airSpinMul: 1.06,
    gripMul: 1.02,
  },
  SLOPESTYLE: {
    id: 'SLOPESTYLE',
    label: 'SLOPESTYLE',
    subtitle: 'SNAPPY POP & FAST SPINS',
    speedMul: 0.97,
    pedalMul: 1.04,
    hopMul: 1.16,
    airSpinMul: 1.26,
    gripMul: 0.98,
  },
};

export const SUSPENSION_PRESETS: Record<SuspensionPresetId, SuspensionPreset> = {
  PLUSH: {
    id: 'PLUSH',
    label: 'PLUSH',
    subtitle: 'SOAKS ROOTS & BIG DROPS',
    springMul: 0.78,
    dampMul: 0.86,
    gripMul: 1.08,
    hopMul: 0.96,
    rollDragMul: 1.04,
  },
  BALANCED: {
    id: 'BALANCED',
    label: 'BALANCED',
    subtitle: 'FACTORY KOMOREBI TUNE',
    springMul: 1.0,
    dampMul: 1.0,
    gripMul: 1.0,
    hopMul: 1.0,
    rollDragMul: 1.0,
  },
  FIRM: {
    id: 'FIRM',
    label: 'RACE FIRM',
    subtitle: 'FAST ROLL & SHARP PUMP',
    springMul: 1.28,
    dampMul: 1.18,
    gripMul: 0.96,
    hopMul: 1.08,
    rollDragMul: 0.88,
  },
};

export const COLORWAY_PRESETS: Record<ColorwayId, ColorwayPreset> = {
  SUNBREAK: {
    id: 'SUNBREAK',
    label: 'SUNBREAK ORANGE',
    frameHex: 0xe97b45,
    jerseyHex: 0xe97b45,
    accentHex: 0xfbb64b,
    swatchCss: '#e97b45',
  },
  GLACIER: {
    id: 'GLACIER',
    label: 'GLACIER TEAL',
    frameHex: 0x2ca8a0,
    jerseyHex: 0x1e6f6b,
    accentHex: 0xb4f2e8,
    swatchCss: '#2ca8a0',
  },
  SUMMIT: {
    id: 'SUMMIT',
    label: 'SUMMIT GOLD',
    frameHex: 0xf0b341,
    jerseyHex: 0xd9872b,
    accentHex: 0xfff2b2,
    swatchCss: '#f0b341',
  },
  CARBON: {
    id: 'CARBON',
    label: 'STEALTH CARBON',
    frameHex: 0x36404a,
    jerseyHex: 0x242c33,
    accentHex: 0xe97843,
    swatchCss: '#36404a',
  },
  CRIMSON: {
    id: 'CRIMSON',
    label: 'ALPINE CRIMSON',
    frameHex: 0xd43d3d,
    jerseyHex: 0x992329,
    accentHex: 0xffd275,
    swatchCss: '#d43d3d',
  },
};

const TUNING_KEY = 'sunbreak.garageTuning.v1';

export function loadGarageTuning(): GarageTuningState {
  const defaults: GarageTuningState = {
    bikeClass: 'DH',
    suspension: 'BALANCED',
    colorway: 'SUNBREAK',
  };
  try {
    const raw = localStorage.getItem(TUNING_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<GarageTuningState>;
    return {
      bikeClass: parsed.bikeClass && parsed.bikeClass in BIKE_CLASS_PRESETS ? parsed.bikeClass : defaults.bikeClass,
      suspension: parsed.suspension && parsed.suspension in SUSPENSION_PRESETS ? parsed.suspension : defaults.suspension,
      colorway: parsed.colorway && parsed.colorway in COLORWAY_PRESETS ? parsed.colorway : defaults.colorway,
    };
  } catch {
    return defaults;
  }
}

export function saveGarageTuning(state: GarageTuningState): void {
  try {
    localStorage.setItem(TUNING_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage denial.
  }
}

export function computePhysicsTuning(tuning: GarageTuningState, weather: WeatherMode): PhysicsTuning {
  const cls = BIKE_CLASS_PRESETS[tuning.bikeClass];
  const susp = SUSPENSION_PRESETS[tuning.suspension];
  const wx = WEATHER_PRESETS[weather];
  return {
    speedMul: cls.speedMul,
    pedalMul: cls.pedalMul,
    hopMul: cls.hopMul * susp.hopMul,
    airSpinMul: cls.airSpinMul,
    springMul: susp.springMul,
    dampMul: susp.dampMul,
    gripMul: cls.gripMul * susp.gripMul * wx.gripMul,
    rollDragMul: susp.rollDragMul,
  };
}
