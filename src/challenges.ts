import type { WeatherMode } from './types';

export type DailyChallengeKind =
  | 'RAIN_SPEED'
  | 'COMBO_CHAIN'
  | 'NIGHT_RIDE'
  | 'BIG_AIR'
  | 'PARK_FEATURES'
  | 'GOLDEN_STYLE'
  | 'EXPLORER';

export interface DailyChallengeDef {
  kind: DailyChallengeKind;
  title: string;
  description: string;
  target: number;
  unit: string;
  rewardPts: number;
  formatProgress: (val: number, target: number) => string;
}

export interface DailyChallengeStatus {
  dayKey: string;
  def: DailyChallengeDef;
  progress: number;
  completed: boolean;
  pct: number;
  progressText: string;
}

const DAILY_POOL: DailyChallengeDef[] = [
  {
    kind: 'RAIN_SPEED',
    title: 'RAIN RUNNER',
    description: 'Reach 75 KM/H in RAIN weather',
    target: 75,
    unit: 'KM/H',
    rewardPts: 500,
    formatProgress: (v, t) => `${Math.min(t, Math.round(v))}/${t} KM/H`,
  },
  {
    kind: 'COMBO_CHAIN',
    title: 'COMBO KING',
    description: 'Land a 3x trick or park combo',
    target: 3,
    unit: 'TRICKS',
    rewardPts: 500,
    formatProgress: (v, t) => `${Math.min(t, Math.floor(v))}/${t} CHAIN`,
  },
  {
    kind: 'NIGHT_RIDE',
    title: 'NIGHT OWL',
    description: 'Ride 600 M under NIGHT headlamp',
    target: 600,
    unit: 'M',
    rewardPts: 500,
    formatProgress: (v, t) => `${Math.min(t, Math.round(v))}/${t} M`,
  },
  {
    kind: 'BIG_AIR',
    title: 'SKY LAUNCH',
    description: 'Reach 5.5 M air height on any jump',
    target: 5.5,
    unit: 'M',
    rewardPts: 500,
    formatProgress: (v, t) => `${Math.min(t, v).toFixed(1)}/${t.toFixed(1)} M`,
  },
  {
    kind: 'PARK_FEATURES',
    title: 'FLOW ARCHITECT',
    description: 'Hit 2 boost pads, gaps, skinnies, or wallrides',
    target: 2,
    unit: 'SPOTS',
    rewardPts: 500,
    formatProgress: (v, t) => `${Math.min(t, Math.floor(v))}/${t} SPOTS`,
  },
  {
    kind: 'GOLDEN_STYLE',
    title: 'GOLDEN FLOW',
    description: 'Score 1200 STYLE PTS in GOLDEN hour',
    target: 1200,
    unit: 'PTS',
    rewardPts: 500,
    formatProgress: (v, t) => `${Math.min(t, Math.round(v))}/${t} PTS`,
  },
  {
    kind: 'EXPLORER',
    title: 'ALPINE SCOUT',
    description: 'Discover 5 mountain landmarks',
    target: 5,
    unit: 'SPOTS',
    rewardPts: 500,
    formatProgress: (v, t) => `${Math.min(t, Math.floor(v))}/${t} SPOTS`,
  },
];

const STORAGE_KEY = 'sunbreak.dailyChallenge.v1';

export function getUtcDayKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function getChallengeDefForDay(dayKey: string): DailyChallengeDef {
  const parts = dayKey.split('-').map(Number);
  const utcDay = Date.UTC(parts[0] || 2026, (parts[1] || 1) - 1, parts[2] || 1) / 86400000;
  const idx = ((Math.floor(utcDay) % DAILY_POOL.length) + DAILY_POOL.length) % DAILY_POOL.length;
  return DAILY_POOL[idx];
}

interface StoredDailyState {
  dayKey: string;
  progress: number;
  completed: boolean;
}

export class DailyChallengeTracker {
  private dayKey = getUtcDayKey();
  private progress = 0;
  private completed = false;

  constructor() {
    this.load();
  }

  private ensureToday(): void {
    const today = getUtcDayKey();
    if (today !== this.dayKey) {
      this.dayKey = today;
      this.progress = 0;
      this.completed = false;
      this.save();
    }
  }

  private load(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<StoredDailyState>;
      if (parsed.dayKey === this.dayKey) {
        this.progress = typeof parsed.progress === 'number' && Number.isFinite(parsed.progress) ? Math.max(0, parsed.progress) : 0;
        this.completed = Boolean(parsed.completed);
      }
    } catch {
      // Ignore storage denial.
    }
  }

  private save(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        dayKey: this.dayKey,
        progress: Number(this.progress.toFixed(2)),
        completed: this.completed,
      }));
    } catch {
      // Ignore storage denial.
    }
  }

  getStatus(): DailyChallengeStatus {
    this.ensureToday();
    const def = getChallengeDefForDay(this.dayKey);
    const pct = Math.min(100, Math.round((this.progress / def.target) * 100));
    return {
      dayKey: this.dayKey,
      def,
      progress: this.progress,
      completed: this.completed,
      pct,
      progressText: def.formatProgress(this.progress, def.target),
    };
  }

  getCompletedBadgeDay(): string {
    this.ensureToday();
    return this.completed ? this.dayKey : '';
  }

  update(sample: {
    weather: WeatherMode;
    speedKmh: number;
    comboCount: number;
    deltaMeters: number;
    airHeightM: number;
    parkClears: number;
    goldenPointsEarned: number;
    landmarksFound: number;
  }): { justCompleted: boolean; rewardPts: number; def: DailyChallengeDef } | null {
    this.ensureToday();
    if (this.completed) return null;

    const def = getChallengeDefForDay(this.dayKey);
    let next = this.progress;

    if (def.kind === 'RAIN_SPEED') {
      if (sample.weather === 'RAIN') next = Math.max(next, sample.speedKmh);
    } else if (def.kind === 'COMBO_CHAIN') {
      next = Math.max(next, sample.comboCount);
    } else if (def.kind === 'NIGHT_RIDE') {
      if (sample.weather === 'NIGHT') next += Math.max(0, sample.deltaMeters);
    } else if (def.kind === 'BIG_AIR') {
      next = Math.max(next, sample.airHeightM);
    } else if (def.kind === 'PARK_FEATURES') {
      next = Math.max(next, sample.parkClears);
    } else if (def.kind === 'GOLDEN_STYLE') {
      if (sample.weather === 'GOLDEN') next += Math.max(0, sample.goldenPointsEarned);
    } else if (def.kind === 'EXPLORER') {
      next = Math.max(next, sample.landmarksFound);
    }

    if (next > this.progress) {
      this.progress = next;
      if (this.progress >= def.target) {
        this.completed = true;
        this.save();
        return { justCompleted: true, rewardPts: def.rewardPts, def };
      }
      this.save();
    }
    return null;
  }
}
