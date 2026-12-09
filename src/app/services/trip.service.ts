import { Injectable, inject } from '@angular/core';
import {
  Firestore,
  collection,
  addDoc,
  doc,
  setDoc,
  updateDoc,
  writeBatch,
  collectionData,
  query,
  orderBy,
  limit,
  getDocs,
} from '@angular/fire/firestore';
import { Observable } from 'rxjs';
import { RouteBatch, StopRecord, TrackPoint, TravelMode, Trip, TripStatus } from '../models/route.models';

@Injectable({
  providedIn: 'root',
})
export class TripService {
  private firestore = inject(Firestore);
  private tripsCollection = collection(this.firestore, 'trips');

  // 1. Iniciar un nuevo viaje en Firestore
  async createTrip(
    title: string,
    mode: TravelMode = 'walk',
    initialPoint?: TrackPoint
  ): Promise<string> {
    const newTrip: Omit<Trip, 'id'> = {
      title,
      mode,
      status: 'active',
      startedAt: Date.now(),
      distanceMeters: 0,
      stopsCount: 0,
      stops: [],
      ...(initialPoint ? { lastPoint: initialPoint } : {}),
    };

    const docRef = await addDoc(this.tripsCollection, newTrip);
    return docRef.id;
  }

  // 2. Guardar un lote de puntos GPS con ID determinístico (idempotente ante reintentos offline)
  async saveRouteBatch(
    tripId: string,
    batchIndex: number,
    points: TrackPoint[],
    summary?: { distanceMeters: number; stops: StopRecord[] }
  ): Promise<void> {
    if (!points.length) return;

    const batchDocRef = doc(this.firestore, `trips/${tripId}/batches/batch_${batchIndex}`);
    const batchData: Omit<RouteBatch, 'id'> = {
      tripId,
      batchIndex,
      points,
      createdAt: Date.now(),
    };

    await setDoc(batchDocRef, batchData);

    // Actualizamos última ubicación y métricas parciales en el documento padre
    const lastPoint = points[points.length - 1];
    const tripDoc = doc(this.firestore, `trips/${tripId}`);
    await updateDoc(tripDoc, {
      lastPoint,
      ...(summary
        ? {
            distanceMeters: Math.round(summary.distanceMeters),
            stopsCount: summary.stops.length,
            stops: summary.stops,
          }
        : {}),
    });
  }

  // 3. Actualizar estado (ej. pausar / reanudar)
  async updateTripStatus(tripId: string, status: TripStatus): Promise<void> {
    const tripDoc = doc(this.firestore, `trips/${tripId}`);
    await updateDoc(tripDoc, { status });
  }

  // 4. Finalizar viaje con métricas y paradas persistidas
  async finishTrip(
    tripId: string,
    distanceMeters: number,
    stops: StopRecord[]
  ): Promise<void> {
    const tripDoc = doc(this.firestore, `trips/${tripId}`);
    await updateDoc(tripDoc, {
      status: 'completed',
      endedAt: Date.now(),
      distanceMeters: Math.round(distanceMeters),
      stopsCount: stops.length,
      stops,
    });
  }

  // 5. Listar los últimos viajes ordenados del más reciente al más antiguo
  getTrips(maxTrips = 30): Observable<Trip[]> {
    const q = query(this.tripsCollection, orderBy('startedAt', 'desc'), limit(maxTrips));
    return collectionData(q, { idField: 'id' }) as Observable<Trip[]>;
  }

  // 6. Leer todos los lotes de un viaje para reconstruir la ruta en el mapa
  async getTripPoints(tripId: string): Promise<TrackPoint[]> {
    const batchesRef = collection(this.firestore, `trips/${tripId}/batches`);
    const q = query(batchesRef, orderBy('batchIndex', 'asc'));
    const snapshot = await getDocs(q);

    const allPoints: TrackPoint[] = [];
    snapshot.forEach((docSnap) => {
      const data = docSnap.data() as RouteBatch;
      if (data.points?.length) {
        allPoints.push(...data.points);
      }
    });

    return allPoints;
  }

  // 7. Eliminar un viaje junto con todos sus lotes en Firestore (evita subcolecciones huérfanas)
  async deleteTrip(tripId: string): Promise<void> {
    const batchesRef = collection(this.firestore, `trips/${tripId}/batches`);
    const snapshot = await getDocs(batchesRef);
    const docs = snapshot.docs;
    const tripDocRef = doc(this.firestore, `trips/${tripId}`);

    if (docs.length === 0) {
      const batch = writeBatch(this.firestore);
      batch.delete(tripDocRef);
      await batch.commit();
      return;
    }

    for (let i = 0; i < docs.length; i += 450) {
      const batch = writeBatch(this.firestore);
      const chunk = docs.slice(i, i + 450);
      for (const d of chunk) {
        batch.delete(d.ref);
      }
      if (i + 450 >= docs.length) {
        batch.delete(tripDocRef);
      }
      await batch.commit();
    }
  }
}
