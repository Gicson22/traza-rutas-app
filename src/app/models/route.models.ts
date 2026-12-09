export type TripStatus = 'active' | 'paused' | 'completed';

export type TravelMode = 'walk' | 'moto' | 'vehicle';

export type GpsQuality = 'idle' | 'searching' | 'good' | 'fair' | 'poor';

export interface TrackPoint {
  lat: number;
  lng: number;
  timestamp: number; // epoch ms para cálculos rápidos de tiempo y paradas
  speed?: number | null; // m/s (del GPS o estimada)
  accuracy?: number | null; // metros
}

export interface StopRecord {
  id: string;
  lat: number;
  lng: number;
  startedAt: number; // epoch ms
  endedAt: number; // epoch ms
  durationMs: number;
}

export interface RouteBatch {
  id?: string;
  tripId: string;
  batchIndex: number; // 0, 1, 2... para ordenar sin problemas
  points: TrackPoint[];
  createdAt: number;
}

export interface Trip {
  id?: string;
  title: string;
  mode?: TravelMode;
  status: TripStatus;
  startedAt: number;
  endedAt?: number;
  distanceMeters: number;
  stopsCount: number;
  lastPoint?: TrackPoint;
  stops?: StopRecord[];
}
