import type { WeatherMode } from './types';

export interface WeatherAtmosphere {
  id: WeatherMode;
  label: string;
  sunDir: [number, number, number];
  sunDiskColor: number;
  sunGlowColor: number;
  rimColor: number;
  skyLow: number;
  skyHigh: number;
  cloudDark: number;
  cloudLight: number;
  fogColor: number;
  fogNear: number;
  fogFar: number;
  fogMax: number;
  ambientShade: number;
  cloudShade: number;
  rain: number;
  nightMix: number;
  headlampStrength: number;
  sunShaftAlpha: number;
  gripMul: number;
}

export const WEATHER_ORDER: WeatherMode[] = ['DAWN', 'GOLDEN', 'RAIN', 'FOG', 'NIGHT'];

export const WEATHER_PRESETS: Record<WeatherMode, WeatherAtmosphere> = {
  DAWN: {
    id: 'DAWN',
    label: 'DAWN',
    sunDir: [-0.55, 0.50, -0.68],
    sunDiskColor: 0xffeda8,
    sunGlowColor: 0xffe2a3,
    rimColor: 0xffc75e,
    skyLow: 0xe8cf96,
    skyHigh: 0x4f9ea8,
    cloudDark: 0xe0d6b0,
    cloudLight: 0xfff0c7,
    fogColor: 0xa8c7b8,
    fogNear: 120,
    fogFar: 2350,
    fogMax: 0.88,
    ambientShade: 1.0,
    cloudShade: 1.0,
    rain: 0,
    nightMix: 0,
    headlampStrength: 0,
    sunShaftAlpha: 0.055,
    gripMul: 1.0,
  },
  GOLDEN: {
    id: 'GOLDEN',
    label: 'GOLDEN',
    sunDir: [-0.79, 0.24, -0.56],
    sunDiskColor: 0xffd27a,
    sunGlowColor: 0xffab5e,
    rimColor: 0xff9b42,
    skyLow: 0xf4a65d,
    skyHigh: 0x3b6682,
    cloudDark: 0xd99e75,
    cloudLight: 0xffd7a1,
    fogColor: 0xdfa778,
    fogNear: 110,
    fogFar: 2100,
    fogMax: 0.88,
    ambientShade: 0.96,
    cloudShade: 1.0,
    rain: 0,
    nightMix: 0,
    headlampStrength: 0,
    sunShaftAlpha: 0.075,
    gripMul: 1.02,
  },
  RAIN: {
    id: 'RAIN',
    label: 'RAIN',
    sunDir: [-0.45, 0.42, -0.72],
    sunDiskColor: 0xbcd3d2,
    sunGlowColor: 0x9bb7b8,
    rimColor: 0x9ac6ca,
    skyLow: 0x7e9997,
    skyHigh: 0x43616b,
    cloudDark: 0x5c7678,
    cloudLight: 0x8ea6a6,
    fogColor: 0x839c99,
    fogNear: 85,
    fogFar: 1650,
    fogMax: 0.90,
    ambientShade: 0.84,
    cloudShade: 0.82,
    rain: 1,
    nightMix: 0,
    headlampStrength: 0,
    sunShaftAlpha: 0.015,
    gripMul: 0.90,
  },
  FOG: {
    id: 'FOG',
    label: 'FOG',
    sunDir: [-0.42, 0.54, -0.66],
    sunDiskColor: 0xf1efe0,
    sunGlowColor: 0xdbe6df,
    rimColor: 0xd2e4de,
    skyLow: 0xc9dad4,
    skyHigh: 0x85a3a1,
    cloudDark: 0xb7cac4,
    cloudLight: 0xdce8e3,
    fogColor: 0xc4d6d1,
    fogNear: 28,
    fogFar: 360,
    fogMax: 0.94,
    ambientShade: 0.92,
    cloudShade: 0.90,
    rain: 0,
    nightMix: 0,
    headlampStrength: 0.25,
    sunShaftAlpha: 0.025,
    gripMul: 0.96,
  },
  NIGHT: {
    id: 'NIGHT',
    label: 'NIGHT',
    sunDir: [0.46, 0.48, -0.74],
    sunDiskColor: 0xdcebff,
    sunGlowColor: 0x6f96c8,
    rimColor: 0x78a9ea,
    skyLow: 0x172b3d,
    skyHigh: 0x07101b,
    cloudDark: 0x142433,
    cloudLight: 0x263f54,
    fogColor: 0x0f1d2a,
    fogNear: 55,
    fogFar: 920,
    fogMax: 0.94,
    ambientShade: 0.34,
    cloudShade: 0.42,
    rain: 0,
    nightMix: 1,
    headlampStrength: 1.0,
    sunShaftAlpha: 0.0,
    gripMul: 0.98,
  },
};

export function nextWeatherMode(current: WeatherMode): WeatherMode {
  const idx = WEATHER_ORDER.indexOf(current);
  return WEATHER_ORDER[(idx + 1) % WEATHER_ORDER.length];
}

export function normalizeWeatherMode(raw: unknown): WeatherMode {
  if (typeof raw === 'string' && (WEATHER_ORDER as string[]).includes(raw)) {
    return raw as WeatherMode;
  }
  return 'DAWN';
}
