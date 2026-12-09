import { Injectable, inject, signal, computed } from '@angular/core';
import { StopRecord, TrackPoint } from '../models/route.models';
import { TripService } from './trip.service';

interface TrackerBackupState {
  tripId: string;
  batchIndex: number;
  pendingPoints: TrackPoint[];
  allPoints: TrackPoint[];
  distanceMeters: number;
  stops: StopRecord[];
  activeStopStart: TrackPoint | null;
}

@Injectable({
  providedIn: 'root',
})
export class RouteTrackerService {
  private tripService = inject(TripService);

  private readonly BATCH_SIZE = 20;
  private readonly STOP_RADIUS_METERS = 15;
  private readonly MIN_STOP_DURATION_MS = 120_000; // 2 min (ajustable a 300_000 = 5 min)

  private watchId: number | null = null;
  private currentTripId = signal<string | null>(null);
  private batchIndex = 0;

  private pendingPoints = signal<TrackPoint[]>([]);
  private allPoints = signal<TrackPoint[]>([]);
  private stops = signal<StopRecord[]>([]);
  private activeStopAnchor = signal<TrackPoint | null>(null);

  isTracking = computed(() => this.currentTripId() !== null);
  activeTripId = this.currentTripId.asReadonly();
  points = this.allPoints.asReadonly();
  detectedStops = this.stops.asReadonly();
  totalDistanceMeters = signal<number>(0);
  errorMessage = signal<string | null>(null);

  totalStoppedMs = computed(() => {
    const finishedMs = this.stops().reduce((acc, s) => acc + s.durationMs, 0);
    const anchor = this.activeStopAnchor();
    const currentStopMs = anchor ? Math.max(0, Date.now() - anchor.timestamp) : 0;
    return finishedMs + currentStopMs;
  });

  async startRoute(title: string): Promise<string | null> {
    this.errorMessage.set(null);

    if (!('geolocation' in navigator)) {
      this.errorMessage.set('Este dispositivo no soporta geolocalización.');
      return null;
    }

    try {
      const tripId = await this.tripService.createTrip(title);
      this.currentTripId.set(tripId);
      this.batchIndex = 0;
      this.pendingPoints.set([]);
      this.allPoints.set([]);
      this.stops.set([]);
      this.activeStopAnchor.set(null);
      this.totalDistanceMeters.set(0);
      this.persistBackup();

      this.watchId = navigator.geolocation.watchPosition(
        (pos) => {
          void this.handlePosition({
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
          maximumAge: 1000,
          timeout: 15000,
        }
      );

      return tripId;
    } catch (err) {
      console.error(err);
      this.errorMessage.set('No se pudo iniciar el viaje en Firestore.');
      return null;
    }
  }

  private async handlePosition(point: TrackPoint): Promise<void> {
    const tripId = this.currentTripId();
    if (!tripId) return;

    // Ignorar lecturas con precisión pésima (> 80m) si ya tenemos puntos previos
    const currentAll = this.allPoints();
    if (point.accuracy && point.accuracy > 80 && currentAll.length > 0) {
      return;
    }

    const lastPoint = currentAll[currentAll.length - 1];
    if (lastPoint) {
      const deltaMeters = this.haversineMeters(
        lastPoint.lat,
        lastPoint.lng,
        point.lat,
        point.lng
      );

      // Evitar drift estático absurdo si el punto está pegado
      if (deltaMeters >= 2) {
        this.totalDistanceMeters.update((d) => d + deltaMeters);
      }

      this.evaluateStop(lastPoint, point, deltaMeters);
    }

    const nextAll = [...currentAll, point];
    const nextPending = [...this.pendingPoints(), point];

    this.allPoints.set(nextAll);
    this.pendingPoints.set(nextPending);
    this.persistBackup();

    if (nextPending.length >= this.BATCH_SIZE) {
      await this.flushPendingBatch(tripId);
    }
  }

  private evaluateStop(
    prevPoint: TrackPoint,
    currPoint: TrackPoint,
    deltaMeters: number
  ): void {
    const anchor = this.activeStopAnchor();
    const isStationary =
      deltaMeters <= this.STOP_RADIUS_METERS &&
      (currPoint.speed === null || currPoint.speed === undefined || currPoint.speed < 0.8);

    if (isStationary) {
      if (!anchor) {
        this.activeStopAnchor.set(prevPoint);
      }
      return;
    }

    // Hubo movimiento fuera del radio de parada: cerrar parada si superó el tiempo mínimo
    if (anchor) {
      const durationMs = currPoint.timestamp - anchor.timestamp;
      if (durationMs >= this.MIN_STOP_DURATION_MS) {
        const stop: StopRecord = {
          id: crypto.randomUUID ? crypto.randomUUID() : `${anchor.timestamp}`,
          lat: anchor.lat,
          lng: anchor.lng,
          startedAt: anchor.timestamp,
          endedAt: currPoint.timestamp,
          durationMs,
        };
        this.stops.update((list) => [...list, stop]);
      }
      this.activeStopAnchor.set(null);
    }
  }

  private async flushPendingBatch(tripId: string): Promise<void> {
    const batch = this.pendingPoints();
    if (!batch.length) return;

    this.pendingPoints.set([]);
    await this.tripService.saveRouteBatch(tripId, this.batchIndex++, batch);
    this.persistBackup();
  }

  async finishRoute(): Promise<void> {
    if (this.watchId !== null) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }

    const tripId = this.currentTripId();
    if (!tripId) return;

    // Cerrar parada abierta al finalizar si ya cumplió tiempo mínimo
    const anchor = this.activeStopAnchor();
    const lastPoint = this.allPoints()[this.allPoints().length - 1];
    if (anchor && lastPoint) {
      const durationMs = lastPoint.timestamp - anchor.timestamp;
      if (durationMs >= this.MIN_STOP_DURATION_MS) {
        this.stops.update((list) => [
          ...list,
          {
            id: crypto.randomUUID ? crypto.randomUUID() : `${anchor.timestamp}`,
            lat: anchor.lat,
            lng: anchor.lng,
            startedAt: anchor.timestamp,
            endedAt: lastPoint.timestamp,
            durationMs,
          },
        ]);
      }
    }
    this.activeStopAnchor.set(null);

    await this.flushPendingBatch(tripId);
    await this.tripService.finishTrip(
      tripId,
      Math.round(this.totalDistanceMeters()),
      this.stops().length
    );

    this.clearBackup(tripId);
    this.currentTripId.set(null);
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

  private persistBackup(): void {
    const tripId = this.currentTripId();
    if (!tripId) return;
    const state: TrackerBackupState = {
      tripId,
      batchIndex: this.batchIndex,
      pendingPoints: this.pendingPoints(),
      allPoints: this.allPoints(),
      distanceMeters: this.totalDistanceMeters(),
      stops: this.stops(),
      activeStopStart: this.activeStopAnchor(),
    };
    localStorage.setItem(`traza_rutas_backup_${tripId}`, JSON.stringify(state));
  }

  private clearBackup(tripId: string): void {
    localStorage.removeItem(`traza_rutas_backup_${tripId}`);
  }

  getSavedBackup(): TrackerBackupState | null {
    const key = Object.keys(localStorage).find((k) =>
      k.startsWith('traza_rutas_backup_')
    );
    if (!key) return null;

    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as TrackerBackupState) : null;
    } catch {
      return null;
    }
  }

  async restoreAndFinishBackup(backup: TrackerBackupState): Promise<void> {
    this.currentTripId.set(backup.tripId);
    this.batchIndex = backup.batchIndex;
    this.allPoints.set(backup.allPoints);
    this.pendingPoints.set(backup.pendingPoints);
    this.totalDistanceMeters.set(backup.distanceMeters);
    this.stops.set(backup.stops);
    this.activeStopAnchor.set(backup.activeStopStart);

    await this.flushPendingBatch(backup.tripId);
    await this.tripService.finishTrip(
      backup.tripId,
      Math.round(this.totalDistanceMeters()),
      this.stops().length
    );

    this.clearBackup(backup.tripId);
    this.currentTripId.set(null);
  }
}