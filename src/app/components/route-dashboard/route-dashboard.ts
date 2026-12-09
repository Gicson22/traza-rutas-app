import {
  Component,
  OnInit,
  OnDestroy,
  inject,
  signal,
  effect,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import * as L from 'leaflet';
import { RouteTrackerService } from '../../services/route-tracker.service';
import { TripService } from '../../services/trip.service';
import { StopRecord, TrackPoint, Trip } from '../../models/route.models';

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

  trips$ = this.tripService.getTrips();
  routeTitle = '';
  selectedTripId = signal<string | null>(null);
  locationNotice = signal<string | null>(null);
  mapLayer = signal<MapLayerMode>('street');

  private map!: L.Map;
  private streetLayer!: L.TileLayer;
  private satelliteLayer!: L.TileLayer;
  private polyline!: L.Polyline;
  private liveMarker?: L.CircleMarker;
  private accuracyCircle?: L.Circle;
  private stopsLayer = L.layerGroup();

  constructor() {
    effect(() => {
      if (!this.tracker.isTracking()) return;
      const pts = this.tracker.points();
      const stops = this.tracker.detectedStops();
      if (this.map && pts.length > 0) {
        this.renderRouteOnMap(pts, stops, true);
      }
    });
  }

  ngOnInit(): void {
    this.initMap();
    this.centerOnCurrentLocation();
  }

  private initMap(): void {
    this.map = L.map('route-map').setView([-3.5031, -80.2731], 14);

    this.streetLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '© OpenStreetMap',
    });

    this.satelliteLayer = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      {
        maxZoom: 19,
        attribution: 'Tiles © Esri',
      }
    );

    this.streetLayer.addTo(this.map);

    this.polyline = L.polyline([], {
      color: '#2563eb',
      weight: 5,
      opacity: 0.9,
    }).addTo(this.map);

    this.stopsLayer.addTo(this.map);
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

    if (!('geolocation' in navigator)) {
      this.locationNotice.set('Este navegador no soporta geolocalización.');
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        this.setCurrentPositionMarker(
          pos.coords.latitude,
          pos.coords.longitude,
          pos.coords.accuracy,
          17
        );
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          this.locationNotice.set(
            'Permiso de ubicación denegado. Actívalo en el candado de la barra de dirección.'
          );
        } else {
          this.locationNotice.set(
            `No se pudo obtener ubicación en laptop (${err.message}).`
          );
        }
      },
      {
        enableHighAccuracy: false,
        timeout: 10000,
        maximumAge: 30000,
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

    if (!this.liveMarker) {
      this.liveMarker = L.circleMarker(latLng, {
        radius: 9,
        color: '#ffffff',
        weight: 2,
        fillColor: '#2563eb',
        fillOpacity: 1,
      })
        .bindPopup('Estás aquí')
        .addTo(this.map);
    } else {
      this.liveMarker.setLatLng(latLng);
    }

    if (accuracy && accuracy > 0) {
      if (!this.accuracyCircle) {
        this.accuracyCircle = L.circle(latLng, {
          radius: Math.min(accuracy, 500),
          color: '#3b82f6',
          fillColor: '#93c5fd',
          fillOpacity: 0.2,
          weight: 1,
        }).addTo(this.map);
      } else {
        this.accuracyCircle.setLatLng(latLng).setRadius(Math.min(accuracy, 500));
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
    this.locationNotice.set(null);
    this.stopsLayer.clearLayers();
    this.polyline.setLatLngs([]);

    const tripId = await this.tracker.startRoute(cleanTitle);
    if (tripId) {
      this.selectedTripId.set(tripId);
      this.routeTitle = '';
      this.centerOnCurrentLocation();
    }
  }

  async onStop(): Promise<void> {
    await this.tracker.finishRoute();
  }

  async onSelectTrip(trip: Trip): Promise<void> {
    if (!trip.id || this.tracker.isTracking()) return;
    this.selectedTripId.set(trip.id);

    const points = await this.tripService.getTripPoints(trip.id);
    if (!points.length) {
      this.polyline.setLatLngs([]);
      this.stopsLayer.clearLayers();
      return;
    }

    const stops = this.computeStopsFromPoints(points);
    this.renderRouteOnMap(points, stops, false);

    if (this.polyline.getLatLngs().length > 0) {
      this.map.fitBounds(this.polyline.getBounds(), { padding: [30, 30] });
    }
  }

  private renderRouteOnMap(
    points: TrackPoint[],
    stops: StopRecord[],
    followLive: boolean
  ): void {
    const latLngs: L.LatLngExpression[] = points.map((p) => [p.lat, p.lng]);
    this.polyline.setLatLngs(latLngs);

    const last = points[points.length - 1];
    this.setCurrentPositionMarker(last.lat, last.lng, last.accuracy, followLive ? 17 : undefined);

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
      const marker = L.circleMarker([stop.lat, stop.lng], {
        radius: 9,
        color: '#b45309',
        fillColor: '#f59e0b',
        fillOpacity: 0.95,
      }).bindPopup(
        `<strong>Parada</strong><br/>Duración: ${this.formatDuration(stop.durationMs)}<br/>${startStr} – ${endStr}`
      );
      this.stopsLayer.addLayer(marker);
    }
  }

  private computeStopsFromPoints(points: TrackPoint[]): StopRecord[] {
    const result: StopRecord[] = [];
    const radiusMeters = 15;
    const minDurationMs = 120_000;
    let anchor: TrackPoint | null = null;

    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const curr = points[i];
      const dist = this.tracker.haversineMeters(prev.lat, prev.lng, curr.lat, curr.lng);
      const stationary =
        dist <= radiusMeters &&
        (curr.speed === null || curr.speed === undefined || curr.speed < 0.8);

      if (stationary) {
        if (!anchor) anchor = prev;
      } else if (anchor) {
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

    return result;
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

  ngOnDestroy(): void {
    if (this.map) {
      this.map.remove();
    }
  }
}