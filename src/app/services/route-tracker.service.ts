import { Injectable, OnDestroy, inject, signal, computed } from '@angular/core';
import { GpsQuality, StopRecord, TrackPoint, TravelMode } from '../models/route.models';
import { TripService } from './trip.service';

export interface ModeProfile {
  label: string;
  maxAccuracyMeters: number;
  initialMaxAccuracyMeters: number;
  minStepMeters: number;
  maxPlausibleSpeedMps: number;
  stopRadiusMeters: number;
  stopSpeedThresholdMps: number;
  minStopDurationMs: number;
  smoothingAlpha: number;
}

export const TRAVEL_MODE_PROFILES: Record<TravelMode, ModeProfile> = {
  walk: {
    label: 'A pie',
    maxAccuracyMeters: 25,
    initialMaxAccuracyMeters: 30,
    minStepMeters: 5,
    maxPlausibleSpeedMps: 6.5, // ~23 km/h max para descartar saltos
    stopRadiusMeters: 15,
    stopSpeedThresholdMps: 0.8,
    minStopDurationMs: 120_000, // 2 min
    smoothingAlpha: 0.55,
  },
  moto: {
    label: 'Moto',
    maxAccuracyMeters: 35,
    initialMaxAccuracyMeters: 40,
    minStepMeters: 9,
    maxPlausibleSpeedMps: 38, // ~137 km/h
    stopRadiusMeters: 15,
    stopSpeedThresholdMps: 1.1,
    minStopDurationMs: 120_000,
    smoothingAlpha: 0.72,
  },
  vehicle: {
    label: 'Vehículo',
    maxAccuracyMeters: 40,
    initialMaxAccuracyMeters: 45,
    minStepMeters: 12,
    maxPlausibleSpeedMps: 45, // ~162 km/h
    stopRadiusMeters: 15,
    stopSpeedThresholdMps: 1.2,
    minStopDurationMs: 120_000,
    smoothingAlpha: 0.75,
  },
};

export interface TrackerBackupState {
  tripId: string;
  mode: TravelMode;
  batchIndex: number;
  pendingPoints: TrackPoint[];
  distanceMeters: number;
  stops: StopRecord[];
  activeStopStart: TrackPoint | null;
  lastAcceptedPoint: TrackPoint | null;
}

@Injectable({
  providedIn: 'root',
})
export class RouteTrackerService implements OnDestroy {
  private tripService = inject(TripService);

  private readonly BATCH_SIZE = 20;
  private readonly BACKUP_PREFIX = 'traza_rutas_backup_';

  private watchId: number | null = null;
  private stopTimerId: ReturnType<typeof setInterval> | null = null;
  private wakeLock: WakeLockSentinel | null = null;
  private flushQueue: Promise<void> = Promise.resolve();

  // Estado interno del filtro GPS (no persistido en lote)
  private lastRawValid: TrackPoint | null = null;
  private smoothedCoord: { lat: number; lng: number } | null = null;
  private lastSmoothedSpeed: number | null = null;
  private consecutiveJumpCount = 0;
  private stopCandidate: TrackPoint | null = null;
  private stopExitStrikes = 0;

  private currentTripId = signal<string | null>(null);
  private paused = signal<boolean>(false);
  private batchIndex = 0;
  private nowMs = signal<number>(Date.now());

  private pendingPoints = signal<TrackPoint[]>([]);
  private allPoints = signal<TrackPoint[]>([]);
  private stops = signal<StopRecord[]>([]);
  private activeStopAnchor = signal<TrackPoint | null>(null);

  travelMode = signal<TravelMode>('walk');
  isTracking = computed(() => this.currentTripId() !== null);
  isPaused = this.paused.asReadonly();
  activeTripId = this.currentTripId.asReadonly();
  points = this.allPoints.asReadonly();
  livePosition = signal<TrackPoint | null>(null);
  gpsQuality = signal<GpsQuality>('idle');
  lastAccuracyMeters = signal<number | null>(null);
  detectedStops = this.stops.asReadonly();
  isCurrentlyStopped = computed(() => this.activeStopAnchor() !== null);
  totalDistanceMeters = signal<number>(0);
  errorMessage = signal<string | null>(null);

  totalStoppedMs = computed(() => {
    const finishedMs = this.stops().reduce((acc, s) => acc + s.durationMs, 0);
    const anchor = this.activeStopAnchor();
    const currentStopMs =
      anchor && !this.paused() ? Math.max(0, this.nowMs() - anchor.timestamp) : 0;
    return finishedMs + currentStopMs;
  });

  private visibilityListener = (): void => {
    if (document.visibilityState === 'visible' && this.isTracking() && !this.paused()) {
      void this.acquireWakeLock();
      // Reiniciar suavizado al volver de segundo plano para evitar saltos artificiales
      this.smoothedCoord = null;
      this.lastRawValid = null;
    }
  };

  constructor() {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.visibilityListener);
    }
  }

  setTravelMode(mode: TravelMode): void {
    if (this.isTracking()) return;
    this.travelMode.set(mode);
  }

  async startRoute(title: string, mode = this.travelMode()): Promise<string | null> {
    this.errorMessage.set(null);

    if (!('geolocation' in navigator)) {
      this.errorMessage.set('Este dispositivo no soporta geolocalización.');
      return null;
    }

    try {
      this.travelMode.set(mode);
      const tripId = await this.tripService.createTrip(title, mode);
      this.resetTrackingBuffers();
      this.currentTripId.set(tripId);
      this.paused.set(false);
      this.gpsQuality.set('searching');
      this.persistBackup();

      this.startWatchPosition();
      this.startStopTicker();
      void this.acquireWakeLock();

      return tripId;
    } catch (err) {
      console.error(err);
      this.errorMessage.set('No se pudo iniciar el viaje en Firestore.');
      return null;
    }
  }

  async pauseRoute(): Promise<void> {
    const tripId = this.currentTripId();
    if (!tripId || this.paused()) return;

    this.paused.set(true);
    this.clearWatchPosition();
    this.stopStopTicker();
    void this.releaseWakeLock();

    // Cerrar parada en curso al pausar si ya cumplió el mínimo
    this.closeActiveStopIfQualified(this.nowMs());
    this.persistBackup();

    try {
      await this.tripService.updateTripStatus(tripId, 'paused');
    } catch (err) {
      console.error(err);
    }
  }

  async resumeRoute(): Promise<void> {
    const tripId = this.currentTripId();
    if (!tripId || !this.paused()) return;

    this.paused.set(false);
    this.lastRawValid = null;
    this.smoothedCoord = null;
    this.lastSmoothedSpeed = null;
    this.consecutiveJumpCount = 0;
    this.stopCandidate = null;
    this.gpsQuality.set('searching');

    this.startWatchPosition();
    this.startStopTicker();
    void this.acquireWakeLock();

    try {
      await this.tripService.updateTripStatus(tripId, 'active');
    } catch (err) {
      console.error(err);
    }
  }

  /**
   * Procesa una lectura GPS aplicando filtros de precisión, anti-saltos,
   * suavizado EMA, detección de paradas y admisión selectiva de vértices.
   */
  async processPosition(raw: TrackPoint): Promise<void> {
    const tripId = this.currentTripId();
    if (!tripId || this.paused()) return;

    const profile = TRAVEL_MODE_PROFILES[this.travelMode()];
    const accuracy = raw.accuracy;

    if (accuracy === null || accuracy === undefined || !Number.isFinite(accuracy) || accuracy <= 0) {
      return;
    }

    this.lastAccuracyMeters.set(Math.round(accuracy));
    this.updateGpsQuality(accuracy, profile);

    if (this.lastRawValid && raw.timestamp <= this.lastRawValid.timestamp) {
      return;
    }

    const currentAll = this.allPoints();

    // Exigir precisión razonable antes de fijar el primer punto (evita saltos desde torre celular)
    if (currentAll.length === 0 && accuracy > profile.initialMaxAccuracyMeters) {
      this.gpsQuality.set('searching');
      return;
    }

    if (accuracy > profile.maxAccuracyMeters) {
      return;
    }

    // Filtro anti-teletransporte (saltos imposibles entre lecturas consecutivas)
    let dtSec = 1;
    if (this.lastRawValid) {
      dtSec = Math.max(0.1, (raw.timestamp - this.lastRawValid.timestamp) / 1000);
      const rawDelta = this.haversineMeters(
        this.lastRawValid.lat,
        this.lastRawValid.lng,
        raw.lat,
        raw.lng
      );

      if (dtSec < 30 && rawDelta / dtSec > profile.maxPlausibleSpeedMps) {
        this.consecutiveJumpCount++;
        if (this.consecutiveJumpCount < 3) {
          return;
        }
        // Si 3 lecturas seguidas confirman la nueva zona (ej. salida de túnel), reanclar
        this.smoothedCoord = null;
        this.consecutiveJumpCount = 0;
      } else {
        this.consecutiveJumpCount = 0;
      }
    }

    // Suavizado EMA ponderado por precisión para eliminar zigzag
    const prevSmoothed = this.smoothedCoord;
    let smoothed: { lat: number; lng: number };
    if (!prevSmoothed || dtSec > 20) {
      smoothed = { lat: raw.lat, lng: raw.lng };
    } else {
      const accFactor = Math.min(1, 10 / Math.max(5, accuracy));
      const alpha = Math.min(0.88, Math.max(0.3, profile.smoothingAlpha * (0.6 + 0.4 * accFactor)));
      smoothed = {
        lat: prevSmoothed.lat + alpha * (raw.lat - prevSmoothed.lat),
        lng: prevSmoothed.lng + alpha * (raw.lng - prevSmoothed.lng),
      };
    }

    // Velocidad efectiva: usar GPS nativo si viene disponible; si es null, derivar sin subestimar pasos largos
    let effectiveSpeed = 0;
    if (raw.speed !== null && raw.speed !== undefined && Number.isFinite(raw.speed) && raw.speed >= 0) {
      effectiveSpeed = raw.speed;
    } else if (this.lastRawValid && dtSec > 0) {
      const rawStepMeters = this.haversineMeters(
        this.lastRawValid.lat,
        this.lastRawValid.lng,
        raw.lat,
        raw.lng
      );
      const instSpeed = rawStepMeters / dtSec;
      effectiveSpeed =
        dtSec >= 5 || this.lastSmoothedSpeed === null
          ? instSpeed
          : 0.45 * instSpeed + 0.55 * this.lastSmoothedSpeed;
    }

    this.smoothedCoord = smoothed;
    this.lastRawValid = raw;
    this.lastSmoothedSpeed = effectiveSpeed;

    const filteredPoint: TrackPoint = {
      lat: smoothed.lat,
      lng: smoothed.lng,
      timestamp: raw.timestamp,
      speed: Number(effectiveSpeed.toFixed(2)),
      accuracy: Math.round(accuracy),
    };

    this.livePosition.set(filteredPoint);

    if (currentAll.length > 0) {
      this.evaluateStop(filteredPoint, effectiveSpeed, profile);
    }

    const lastAccepted = currentAll[currentAll.length - 1];
    if (!lastAccepted) {
      this.admitVertex(filteredPoint, 0, tripId);
      return;
    }

    // Mientras esté dentro de una parada activa, no guardar puntos redundantes ni sumar drift
    if (this.activeStopAnchor() !== null) {
      return;
    }

    const distFromLast = this.haversineMeters(
      lastAccepted.lat,
      lastAccepted.lng,
      filteredPoint.lat,
      filteredPoint.lng
    );
    const dtFromLast = filteredPoint.timestamp - lastAccepted.timestamp;

    const minRequired = Math.max(
      profile.minStepMeters,
      Math.min(accuracy * 0.5, profile.minStepMeters * 1.8)
    );

    let isSharpTurn = false;
    if (currentAll.length >= 2 && distFromLast >= profile.minStepMeters * 0.6) {
      const prevAccepted = currentAll[currentAll.length - 2];
      const b1 = this.bearingDegrees(prevAccepted, lastAccepted);
      const b2 = this.bearingDegrees(lastAccepted, filteredPoint);
      const turnAngle = Math.abs(((b2 - b1 + 540) % 360) - 180);
      isSharpTurn = turnAngle >= 22;
    }

    const isPeriodicCheck = dtFromLast >= 20_000 && distFromLast >= 3;

    if (distFromLast >= minRequired || isSharpTurn || isPeriodicCheck) {
      this.admitVertex(filteredPoint, distFromLast, tripId);
    }
  }

  private admitVertex(point: TrackPoint, deltaMeters: number, tripId: string): void {
    if (deltaMeters > 0) {
      this.totalDistanceMeters.update((d) => d + deltaMeters);
    }

    this.allPoints.update((list) => [...list, point]);
    this.pendingPoints.update((list) => [...list, point]);
    this.persistBackup();

    if (this.pendingPoints().length >= this.BATCH_SIZE) {
      void this.enqueueFlush(tripId);
    }
  }

  private evaluateStop(
    currPoint: TrackPoint,
    effectiveSpeed: number,
    profile: ModeProfile
  ): void {
    const anchor = this.activeStopAnchor();

    if (!anchor) {
      if (effectiveSpeed < profile.stopSpeedThresholdMps) {
        if (!this.stopCandidate) {
          this.stopCandidate = currPoint;
          return;
        }
        const distFromCandidate = this.haversineMeters(
          this.stopCandidate.lat,
          this.stopCandidate.lng,
          currPoint.lat,
          currPoint.lng
        );
        if (distFromCandidate <= profile.stopRadiusMeters) {
          // Confirmar ancla retrotrayendo el inicio al primer punto candidato
          this.activeStopAnchor.set(this.stopCandidate);
          this.stopCandidate = null;
          this.stopExitStrikes = 0;
          this.nowMs.set(currPoint.timestamp);
        } else {
          this.stopCandidate = currPoint;
        }
      } else {
        this.stopCandidate = null;
      }
      return;
    }

    const distFromAnchor = this.haversineMeters(
      anchor.lat,
      anchor.lng,
      currPoint.lat,
      currPoint.lng
    );
    const withinRadius = distFromAnchor <= profile.stopRadiusMeters;
    const lowSpeed = effectiveSpeed < profile.stopSpeedThresholdMps * 1.4;

    if (withinRadius && lowSpeed) {
      this.stopExitStrikes = 0;
      return;
    }

    // Histéresis para no romper una parada por un único salto GPS leve
    this.stopExitStrikes++;
    const strongExit =
      distFromAnchor > profile.stopRadiusMeters * 2 ||
      effectiveSpeed >= profile.stopSpeedThresholdMps * 2;

    if (strongExit || this.stopExitStrikes >= 2) {
      this.closeActiveStopIfQualified(currPoint.timestamp);
      this.stopExitStrikes = 0;
    }
  }

  private closeActiveStopIfQualified(endedAtMs: number): void {
    const anchor = this.activeStopAnchor();
    if (!anchor) return;

    const profile = TRAVEL_MODE_PROFILES[this.travelMode()];
    const durationMs = endedAtMs - anchor.timestamp;

    if (durationMs >= profile.minStopDurationMs) {
      const stop: StopRecord = {
        id:
          typeof crypto !== 'undefined' && crypto.randomUUID
            ? crypto.randomUUID()
            : `${anchor.timestamp}`,
        lat: anchor.lat,
        lng: anchor.lng,
        startedAt: anchor.timestamp,
        endedAt: endedAtMs,
        durationMs,
      };
      this.stops.update((list) => [...list, stop]);
    }

    this.activeStopAnchor.set(null);
  }

  private enqueueFlush(tripId: string): Promise<void> {
    const batch = this.pendingPoints();
    if (!batch.length) return this.flushQueue;

    const currentBatchIndex = this.batchIndex++;
    this.pendingPoints.set([]);
    this.persistBackup();

    const summary = {
      distanceMeters: this.totalDistanceMeters(),
      stops: this.stops(),
    };

    this.flushQueue = this.flushQueue
      .then(() => this.tripService.saveRouteBatch(tripId, currentBatchIndex, batch, summary))
      .catch((err) => {
        console.error('Error guardando lote en Firestore:', err);
        this.errorMessage.set('Error temporal de red; se reintentará al sincronizar.');
      });

    return this.flushQueue;
  }

  async finishRoute(): Promise<void> {
    this.clearWatchPosition();
    this.stopStopTicker();
    void this.releaseWakeLock();

    const tripId = this.currentTripId();
    if (!tripId) return;

    const endTimestamp =
      this.livePosition()?.timestamp ??
      this.allPoints()[this.allPoints().length - 1]?.timestamp ??
      Date.now();
    this.closeActiveStopIfQualified(endTimestamp);

    await this.enqueueFlush(tripId);
    await this.tripService.finishTrip(tripId, this.totalDistanceMeters(), this.stops());

    this.clearBackup(tripId);
    this.currentTripId.set(null);
    this.paused.set(false);
    this.gpsQuality.set('idle');
  }

  haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371000;
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  private bearingDegrees(from: { lat: number; lng: number }, to: { lat: number; lng: number }): number {
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const toDeg = (rad: number) => (rad * 180) / Math.PI;
    const lat1 = toRad(from.lat);
    const lat2 = toRad(to.lat);
    const dLon = toRad(to.lng - from.lng);
    const y = Math.sin(dLon) * Math.cos(lat2);
    const x =
      Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
  }

  private updateGpsQuality(accuracy: number, profile: ModeProfile): void {
    if (accuracy <= 12) {
      this.gpsQuality.set('good');
    } else if (accuracy <= profile.maxAccuracyMeters) {
      this.gpsQuality.set('fair');
    } else {
      this.gpsQuality.set('poor');
    }
  }

  private startWatchPosition(): void {
    this.clearWatchPosition();
    this.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        void this.processPosition({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          timestamp: pos.timestamp,
          speed: pos.coords.speed,
          accuracy: pos.coords.accuracy,
        });
      },
      (err) => {
        this.errorMessage.set(`GPS: ${err.message}`);
      },
      {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: 15000,
      }
    );
  }

  private clearWatchPosition(): void {
    if (this.watchId !== null) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
  }

  private startStopTicker(): void {
    this.stopStopTicker();
    this.stopTimerId = setInterval(() => {
      if (this.activeStopAnchor() !== null && !this.paused()) {
        this.nowMs.set(Date.now());
      }
    }, 1000);
  }

  private stopStopTicker(): void {
    if (this.stopTimerId !== null) {
      clearInterval(this.stopTimerId);
      this.stopTimerId = null;
    }
  }

  private async acquireWakeLock(): Promise<void> {
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    if (this.wakeLock && !this.wakeLock.released) return;

    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
    } catch {
      // Ignorar si el navegador o modo ahorro bloquea Wake Lock
    }
  }

  private async releaseWakeLock(): Promise<void> {
    if (!this.wakeLock) return;
    try {
      await this.wakeLock.release();
    } catch {
      // noop
    } finally {
      this.wakeLock = null;
    }
  }

  private resetTrackingBuffers(): void {
    this.batchIndex = 0;
    this.lastRawValid = null;
    this.smoothedCoord = null;
    this.lastSmoothedSpeed = null;
    this.consecutiveJumpCount = 0;
    this.stopCandidate = null;
    this.stopExitStrikes = 0;
    this.pendingPoints.set([]);
    this.allPoints.set([]);
    this.stops.set([]);
    this.activeStopAnchor.set(null);
    this.livePosition.set(null);
    this.lastAccuracyMeters.set(null);
    this.totalDistanceMeters.set(0);
    this.nowMs.set(Date.now());
    this.flushQueue = Promise.resolve();
  }

  private persistBackup(): void {
    const tripId = this.currentTripId();
    if (!tripId || typeof localStorage === 'undefined') return;

    const all = this.allPoints();
    const state: TrackerBackupState = {
      tripId,
      mode: this.travelMode(),
      batchIndex: this.batchIndex,
      pendingPoints: this.pendingPoints(),
      distanceMeters: this.totalDistanceMeters(),
      stops: this.stops(),
      activeStopStart: this.activeStopAnchor(),
      lastAcceptedPoint: all[all.length - 1] ?? null,
    };

    try {
      localStorage.setItem(`${this.BACKUP_PREFIX}${tripId}`, JSON.stringify(state));
    } catch {
      // Ignorar si el almacenamiento local está lleno o restringido
    }
  }

  clearBackup(tripId: string): void {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(`${this.BACKUP_PREFIX}${tripId}`);
  }

  getSavedBackup(): TrackerBackupState | null {
    if (typeof localStorage === 'undefined') return null;
    const key = Object.keys(localStorage).find((k) => k.startsWith(this.BACKUP_PREFIX));
    if (!key) return null;

    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as TrackerBackupState) : null;
    } catch {
      return null;
    }
  }

  async restoreAndFinishBackup(backup: TrackerBackupState): Promise<void> {
    this.resetTrackingBuffers();
    this.currentTripId.set(backup.tripId);
    this.travelMode.set(backup.mode ?? 'walk');
    this.batchIndex = backup.batchIndex;
    this.pendingPoints.set(backup.pendingPoints ?? []);
    this.totalDistanceMeters.set(backup.distanceMeters ?? 0);
    this.stops.set(backup.stops ?? []);
    this.activeStopAnchor.set(backup.activeStopStart ?? null);

    const endMs =
      backup.pendingPoints?.[backup.pendingPoints.length - 1]?.timestamp ??
      backup.lastAcceptedPoint?.timestamp ??
      Date.now();
    this.closeActiveStopIfQualified(endMs);

    await this.enqueueFlush(backup.tripId);
    await this.tripService.finishTrip(backup.tripId, this.totalDistanceMeters(), this.stops());

    this.clearBackup(backup.tripId);
    this.currentTripId.set(null);
  }

  ngOnDestroy(): void {
    this.clearWatchPosition();
    this.stopStopTicker();
    void this.releaseWakeLock();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
    }
  }
}
