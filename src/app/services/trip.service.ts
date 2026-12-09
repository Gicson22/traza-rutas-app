import { Injectable, inject } from '@angular/core';
import {
  Firestore,
  collection,
  addDoc,
  doc,
  updateDoc,
  collectionData,
  query,
  orderBy,
  getDocs,
} from '@angular/fire/firestore';
import { Observable } from 'rxjs';
import { RouteBatch, TrackPoint, Trip } from '../models/route.models';

@Injectable({
  providedIn: 'root',
})
export class TripService {
  private firestore = inject(Firestore);
  private tripsCollection = collection(this.firestore, 'trips');

  // 1. Iniciar un nuevo viaje en Firestore
  async createTrip(title: string, initialPoint?: TrackPoint): Promise<string> {
    const newTrip: Omit<Trip, 'id'> = {
      title,
      status: 'active',
      startedAt: Date.now(),
      distanceMeters: 0,
      stopsCount: 0,
      ...(initialPoint ? { lastPoint: initialPoint } : {}),
    };

    const docRef = await addDoc(this.tripsCollection, newTrip);
    return docRef.id;
  }

  // 2. Guardar un lote de puntos GPS (en lugar de 1 escritura por segundo)
  async saveRouteBatch(
    tripId: string,
    batchIndex: number,
    points: TrackPoint[]
  ): Promise<void> {
    if (!points.length) return;

    const batchesRef = collection(this.firestore, `trips/${tripId}/batches`);
    const batchData: Omit<RouteBatch, 'id'> = {
      tripId,
      batchIndex,
      points,
      createdAt: Date.now(),
    };

    await addDoc(batchesRef, batchData);

    // Actualizamos solo la última ubicación en el documento padre
    const lastPoint = points[points.length - 1];
    const tripDoc = doc(this.firestore, `trips/${tripId}`);
    await updateDoc(tripDoc, { lastPoint });
  }

  // 3. Finalizar viaje con métricas calculadas
  async finishTrip(
    tripId: string,
    distanceMeters: number,
    stopsCount: number
  ): Promise<void> {
    const tripDoc = doc(this.firestore, `trips/${tripId}`);
    await updateDoc(tripDoc, {
      status: 'completed',
      endedAt: Date.now(),
      distanceMeters,
      stopsCount,
    });
  }

  // 4. Listar viajes ordenados del más reciente al más antiguo
  getTrips(): Observable<Trip[]> {
    const q = query(this.tripsCollection, orderBy('startedAt', 'desc'));
    return collectionData(q, { idField: 'id' }) as Observable<Trip[]>;
  }

  // 5. Leer todos los lotes de un viaje para reconstruir la ruta en el mapa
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
}