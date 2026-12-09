import {
  Component,
  OnInit,
  OnDestroy,
  inject,
  signal,
  computed,
  effect,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import * as L from 'leaflet';
import {
  RouteTrackerService,
  TRAVEL_MODE_PROFILES,
  TrackerBackupState,
} from '../../services/route-tracker.service';
import { TripService } from '../../services/trip.service';
import { StopRecord, TrackPoint, TravelMode, Trip } from '../../models/route.models';

export type MapLayerMode = 'street' | 'satellite';

@Component({
  selector: 'app-route-dashboard',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './route-dashboard.html',
  styleUrl: './route-dashboard.css',
})
export class RouteDashboardComponent implements OnInit, OnDestroy {
  tracker = inject(RouteTrackerService);
  private tripService = inject(TripService);

  readonly travelModes: { id: TravelMode; label: string; icon: string }[] = [
    { id: 'walk', label: TRAVEL_MODE_PROFILES.walk.label, icon: '🚶' },
    { id: 'moto', label: TRAVEL_MODE_PROFILES.moto.label, icon: '🏍️' },
    { id: 'vehicle', label: TRAVEL_MODE_PROFILES.vehicle.label, icon: '🚗' },
  ];

  trips$ = this.tripService.getTrips();
  routeTitle = '';
  selectedTripId = signal<string | null>(null);
  locationNotice = signal<string | null>(null);
  mapLayer = signal<MapLayerMode>('street');
  autoFollow = signal<boolean>(true);
  pendingBackup = signal<TrackerBackupState | null>(null);
  isRestoringBackup = signal<boolean>(false);
  confirmDeleteTripId = signal<string | null>(null);
  deletingTripId = signal<string | null>(null);

  private manualLocation = signal<TrackPoint | null>(null);
  private selectedTripLastPoint = signal<TrackPoint | null>(null);
  private hasZoomedToLive = false;

  activeCoordinate = computed(() => {
    return (
      this.tracker.livePosition() ??
      this.manualLocation() ??
      this.selectedTripLastPoint()
    );
  });

  googleMapsUrl = computed(() => {
    const coord = this.activeCoordinate();
    if (!coord) return null;
    return this.buildGoogleMapsUrl(coord.lat, coord.lng);
  });

  gpsStatusLabel = computed(() => {
    const q = this.tracker.gpsQuality();
    const acc = this.tracker.lastAccuracyMeters();
    const accText = acc !== null ? ` ±${acc} m` : '';
    switch (q) {
      case 'searching':
        return acc !== null ? `Buscando GPS preciso${accText}` : 'Buscando señal GPS...';
      case 'good':
        return `GPS preciso${accText}`;
      case 'fair':
        return `GPS aceptable${accText}`;
      case 'poor':
        return `Señal débil${accText} (filtrada)`;
      default:
        return 'GPS en espera';
    }
  });

  private map!: L.Map;
  private streetLayer!: L.TileLayer;
  private satelliteLayer!: L.LayerGroup;
  private polyline!: L.Polyline;
  private liveMarker?: L.CircleMarker;
  private accuracyCircle?: L.Circle;
  private stopsLayer = L.layerGroup();
  private historyMarkersLayer = L.layerGroup();

  constructor() {
    // 1. Marcador en vivo y seguimiento inteligente de cámara (sin pelear con el usuario)
    effect(() => {
      const live = this.tracker.livePosition();
      if (!this.map || !live || !this.tracker.isTracking()) return;

      this.setCurrentPositionMarker(live.lat, live.lng, live.accuracy);

      if (this.autoFollow()) {
        if (!this.hasZoomedToLive) {
          this.map.setView([live.lat, live.lng], Math.max(this.map.getZoom(), 17));
          this.hasZoomedToLive = true;
        } else {
          this.map.panTo([live.lat, live.lng], { animate: true });
        }
      }
    });

    // 2. Polilínea solo cuando se admiten vértices limpios
    effect(() => {
      if (!this.tracker.isTracking() || !this.map) return;
      const pts = this.tracker.points();
      this.polyline.setLatLngs(pts.map((p) => [p.lat, p.lng]));
    });

    // 3. Marcadores de paradas solo cuando cambia la lista de paradas
    effect(() => {
      if (!this.tracker.isTracking() || !this.map) return;
      const stops = this.tracker.detectedStops();
      this.renderStops(stops);
    });
  }

  ngOnInit(): void {
    this.initMap();
    this.pendingBackup.set(this.tracker.getSavedBackup());
    this.centerOnCurrentLocation();
  }

  private initMap(): void {
    this.map = L.map('route-map', {
      preferCanvas: true,
      maxZoom: 19,
    }).setView([-3.5031, -80.2731], 14);

    // Pane superior para etiquetas de calles sobre vista satelital
    const labelsPane = this.map.createPane('labelsPane');
    labelsPane.style.zIndex = '450';
    labelsPane.style.pointerEvents = 'none';

    this.streetLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      maxNativeZoom: 19,
      attribution: '© OpenStreetMap',
    });

    const imageryBase = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      {
        maxZoom: 19,
        maxNativeZoom: 18, // Aprovecha zoom 18 nítido de Esri y evita tiles sin datos en >=19
        attribution: 'Tiles © Esri',
      }
    );

    const satelliteRoads = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
      {
        pane: 'labelsPane',
        maxZoom: 19,
        maxNativeZoom: 18,
      }
    );

    const satellitePlaces = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
      {
        pane: 'labelsPane',
        maxZoom: 19,
        maxNativeZoom: 18,
      }
    );

    this.satelliteLayer = L.layerGroup([imageryBase, satelliteRoads, satellitePlaces]);
    this.streetLayer.addTo(this.map);

    this.polyline = L.polyline([], {
      color: '#2563eb',
      weight: 5,
      opacity: 0.92,
      lineJoin: 'round',
      lineCap: 'round',
    }).addTo(this.map);

    this.stopsLayer.addTo(this.map);
    this.historyMarkersLayer.addTo(this.map);

    // Pausar seguimiento automático si el usuario arrastra el mapa manualmente
    this.map.on('dragstart', () => {
      if (this.autoFollow()) {
        this.autoFollow.set(false);
      }
    });
  }

  setMapLayer(mode: MapLayerMode): void {
    if (!this.map || this.mapLayer() === mode) return;
    this.mapLayer.set(mode);

    if (mode === 'satellite') {
      if (this.map.hasLayer(this.streetLayer)) {
        this.map.removeLayer(this.streetLayer);
      }
      this.satelliteLayer.addTo(this.map);
    } else {
      if (this.map.hasLayer(this.satelliteLayer)) {
        this.map.removeLayer(this.satelliteLayer);
      }
      this.streetLayer.addTo(this.map);
    }
  }

  centerOnCurrentLocation(): void {
    this.locationNotice.set(null);
    this.autoFollow.set(true);

    // Si estamos en ruta y ya hay posición en vivo precisa, centrar sin lanzar otra petición lenta
    const live = this.tracker.livePosition();
    if (this.tracker.isTracking() && live) {
      this.map.setView([live.lat, live.lng], Math.max(this.map.getZoom(), 17), {
        animate: true,
      });
      return;
    }

    if (!('geolocation' in navigator)) {
      this.locationNotice.set('Este navegador no soporta geolocalización.');
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const pt: TrackPoint = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          timestamp: pos.timestamp,
          speed: pos.coords.speed,
          accuracy: pos.coords.accuracy,
        };
        this.manualLocation.set(pt);
        this.setCurrentPositionMarker(pt.lat, pt.lng, pt.accuracy, 17);
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          this.locationNotice.set(
            'Permiso de ubicación denegado. Actívalo en la configuración del navegador.'
          );
        } else {
          // Respaldo con precisión estándar si alta precisión agotó tiempo
          navigator.geolocation.getCurrentPosition(
            (fallbackPos) => {
              const pt: TrackPoint = {
                lat: fallbackPos.coords.latitude,
                lng: fallbackPos.coords.longitude,
                timestamp: fallbackPos.timestamp,
                accuracy: fallbackPos.coords.accuracy,
              };
              this.manualLocation.set(pt);
              this.setCurrentPositionMarker(pt.lat, pt.lng, pt.accuracy, 16);
            },
            () => {
              this.locationNotice.set(`No se pudo obtener la ubicación (${err.message}).`);
            },
            { enableHighAccuracy: false, timeout: 8000, maximumAge: 30000 }
          );
        }
      },
      {
        enableHighAccuracy: true,
        timeout: 12000,
        maximumAge: 5000,
      }
    );
  }

  private setCurrentPositionMarker(
    lat: number,
    lng: number,
    accuracy?: number | null,
    zoom?: number
  ): void {
    if (!this.map) return;
    const latLng: L.LatLngExpression = [lat, lng];
    const mapsUrl = this.buildGoogleMapsUrl(lat, lng);
    const popupHtml = `<strong>Ubicación actual</strong><br/>${lat.toFixed(5)}, ${lng.toFixed(
      5
    )}<br/><a href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Abrir en Google Maps</a>`;

    if (!this.liveMarker) {
      this.liveMarker = L.circleMarker(latLng, {
        radius: 9,
        color: '#ffffff',
        weight: 2,
        fillColor: '#2563eb',
        fillOpacity: 1,
      })
        .bindPopup(popupHtml)
        .addTo(this.map);
    } else {
      this.liveMarker.setLatLng(latLng).setPopupContent(popupHtml);
    }

    if (accuracy && accuracy > 0) {
      const clampedRadius = Math.min(accuracy, 500);
      if (!this.accuracyCircle) {
        this.accuracyCircle = L.circle(latLng, {
          radius: clampedRadius,
          color: '#3b82f6',
          fillColor: '#93c5fd',
          fillOpacity: 0.2,
          weight: 1,
        }).addTo(this.map);
      } else {
        this.accuracyCircle.setLatLng(latLng).setRadius(clampedRadius);
      }
    }

    if (zoom) {
      this.map.setView(latLng, zoom);
    }
  }

  async onStart(): Promise<void> {
    const cleanTitle =
      this.routeTitle.trim() ||
      `Ruta ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    this.selectedTripId.set(null);
    this.selectedTripLastPoint.set(null);
    this.locationNotice.set(null);
    this.autoFollow.set(true);
    this.hasZoomedToLive = false;
    this.stopsLayer.clearLayers();
    this.historyMarkersLayer.clearLayers();
    this.polyline.setLatLngs([]);

    const tripId = await this.tracker.startRoute(cleanTitle);
    if (tripId) {
      this.selectedTripId.set(tripId);
      this.routeTitle = '';
    }
  }

  async onTogglePause(): Promise<void> {
    if (this.tracker.isPaused()) {
      await this.tracker.resumeRoute();
    } else {
      await this.tracker.pauseRoute();
    }
  }

  async onStop(): Promise<void> {
    await this.tracker.finishRoute();
  }

  async onRestoreBackup(): Promise<void> {
    const backup = this.pendingBackup();
    if (!backup || this.isRestoringBackup()) return;
    this.isRestoringBackup.set(true);
    try {
      await this.tracker.restoreAndFinishBackup(backup);
      this.pendingBackup.set(null);
    } finally {
      this.isRestoringBackup.set(false);
    }
  }

  onDiscardBackup(): void {
    const backup = this.pendingBackup();
    if (!backup) return;
    this.tracker.clearBackup(backup.tripId);
    this.pendingBackup.set(null);
  }

  async onSelectTrip(trip: Trip): Promise<void> {
    if (!trip.id || this.tracker.isTracking()) return;
    this.selectedTripId.set(trip.id);
    this.autoFollow.set(false);

    const points = await this.tripService.getTripPoints(trip.id);
    this.historyMarkersLayer.clearLayers();

    if (!points.length) {
      this.polyline.setLatLngs([]);
      this.stopsLayer.clearLayers();
      this.selectedTripLastPoint.set(trip.lastPoint ?? null);
      return;
    }

    const latLngs: L.LatLngExpression[] = points.map((p) => [p.lat, p.lng]);
    this.polyline.setLatLngs(latLngs);

    const first = points[0];
    const last = points[points.length - 1];
    this.selectedTripLastPoint.set(last);

    const startMarker = L.circleMarker([first.lat, first.lng], {
      radius: 8,
      color: '#ffffff',
      weight: 2,
      fillColor: '#16a34a',
      fillOpacity: 1,
    }).bindPopup(
      `<strong>Inicio</strong><br/><a href="${this.buildGoogleMapsUrl(
        first.lat,
        first.lng
      )}" target="_blank" rel="noopener noreferrer">Abrir en Google Maps</a>`
    );

    const endMarker = L.circleMarker([last.lat, last.lng], {
      radius: 8,
      color: '#ffffff',
      weight: 2,
      fillColor: '#dc2626',
      fillOpacity: 1,
    }).bindPopup(
      `<strong>Fin de ruta</strong><br/><a href="${this.buildGoogleMapsUrl(
        last.lat,
        last.lng
      )}" target="_blank" rel="noopener noreferrer">Abrir en Google Maps</a>`
    );

    this.historyMarkersLayer.addLayer(startMarker).addLayer(endMarker);

    const stops = trip.stops ?? this.computeLegacyStopsFromPoints(points);
    this.renderStops(stops);

    if (this.polyline.getLatLngs().length > 0) {
      this.map.fitBounds(this.polyline.getBounds(), { padding: [32, 32], maxZoom: 18 });
    }
  }

  requestDeleteTrip(tripId: string): void {
    this.confirmDeleteTripId.set(this.confirmDeleteTripId() === tripId ? null : tripId);
  }

  cancelDeleteTrip(): void {
    this.confirmDeleteTripId.set(null);
  }

  async confirmDeleteTrip(trip: Trip): Promise<void> {
    if (!trip.id || this.deletingTripId()) return;
    if (this.tracker.isTracking() && this.tracker.activeTripId() === trip.id) return;

    this.deletingTripId.set(trip.id);
    this.locationNotice.set(null);
    try {
      await this.tripService.deleteTrip(trip.id);
      if (this.selectedTripId() === trip.id) {
        this.selectedTripId.set(null);
        this.selectedTripLastPoint.set(null);
        this.polyline.setLatLngs([]);
        this.stopsLayer.clearLayers();
        this.historyMarkersLayer.clearLayers();
      }
      this.confirmDeleteTripId.set(null);
    } catch (err) {
      console.error(err);
      this.locationNotice.set('No se pudo eliminar la ruta de Firestore.');
    } finally {
      this.deletingTripId.set(null);
    }
  }

  private renderStops(stops: StopRecord[]): void {
    this.stopsLayer.clearLayers();
    for (const stop of stops) {
      const startStr = new Date(stop.startedAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      const endStr = new Date(stop.endedAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      const mapsUrl = this.buildGoogleMapsUrl(stop.lat, stop.lng);
      const marker = L.circleMarker([stop.lat, stop.lng], {
        radius: 9,
        color: '#b45309',
        fillColor: '#f59e0b',
        fillOpacity: 0.95,
      }).bindPopup(
        `<strong>Parada</strong><br/>Duración: ${this.formatDuration(
          stop.durationMs
        )}<br/>${startStr} – ${endStr}<br/><a href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Abrir en Google Maps</a>`
      );
      this.stopsLayer.addLayer(marker);
    }
  }

  private computeLegacyStopsFromPoints(points: TrackPoint[]): StopRecord[] {
    const result: StopRecord[] = [];
    const radiusMeters = 15;
    const minDurationMs = 120_000;
    let anchor: TrackPoint | null = null;

    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const curr = points[i];
      const dtSec = Math.max(0.1, (curr.timestamp - prev.timestamp) / 1000);
      const derivedSpeed =
        curr.speed !== null && curr.speed !== undefined
          ? curr.speed
          : this.tracker.haversineMeters(prev.lat, prev.lng, curr.lat, curr.lng) / dtSec;

      if (!anchor) {
        if (derivedSpeed < 0.8) {
          anchor = prev;
        }
        continue;
      }

      const distFromAnchor = this.tracker.haversineMeters(
        anchor.lat,
        anchor.lng,
        curr.lat,
        curr.lng
      );

      if (distFromAnchor > radiusMeters && derivedSpeed >= 0.8) {
        const durationMs = curr.timestamp - anchor.timestamp;
        if (durationMs >= minDurationMs) {
          result.push({
            id: `${anchor.timestamp}`,
            lat: anchor.lat,
            lng: anchor.lng,
            startedAt: anchor.timestamp,
            endedAt: curr.timestamp,
            durationMs,
          });
        }
        anchor = null;
      }
    }

    if (anchor && points.length > 0) {
      const last = points[points.length - 1];
      const durationMs = last.timestamp - anchor.timestamp;
      if (durationMs >= minDurationMs) {
        result.push({
          id: `${anchor.timestamp}`,
          lat: anchor.lat,
          lng: anchor.lng,
          startedAt: anchor.timestamp,
          endedAt: last.timestamp,
          durationMs,
        });
      }
    }

    return result;
  }

  private buildGoogleMapsUrl(lat: number, lng: number): string {
    return `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lng.toFixed(6)}`;
  }

  formatDistance(meters: number): string {
    if (meters >= 1000) {
      return `${(meters / 1000).toFixed(2)} km`;
    }
    return `${Math.round(meters)} m`;
  }

  formatDuration(ms: number): string {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;

    if (hours > 0) return `${hours}h ${mins}m`;
    if (mins > 0) return `${mins}m ${secs}s`;
    return `${secs}s`;
  }

  getTripStatusLabel(status: Trip['status']): string {
    switch (status) {
      case 'active':
        return 'Activa';
      case 'paused':
        return 'Pausada';
      default:
        return 'Completada';
    }
  }

  getModeLabel(mode?: TravelMode): string {
    return mode ? TRAVEL_MODE_PROFILES[mode].label : TRAVEL_MODE_PROFILES.walk.label;
  }

  ngOnDestroy(): void {
    if (this.map) {
      this.map.remove();
    }
  }
}
