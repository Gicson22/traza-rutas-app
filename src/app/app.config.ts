import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideRouter } from '@angular/router';
import { routes } from './app.routes';
import { getApp, initializeApp, provideFirebaseApp } from '@angular/fire/app';
import {
  initializeFirestore,
  provideFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from '@angular/fire/firestore';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes),
    provideFirebaseApp(() =>
      initializeApp({
        apiKey: 'AIzaSyAp-hWwd85qlrLzgKE9bONO-0c7zb8HtA4',
        authDomain: 'traza-rutas-gicson.firebaseapp.com',
        projectId: 'traza-rutas-gicson',
        storageBucket: 'traza-rutas-gicson.firebasestorage.app',
        messagingSenderId: '1033925442955',
        appId: '1:1033925442955:web:d632d59e9cae7adbb9838e',
      }),
    ),
    provideFirestore(() =>
      initializeFirestore(getApp(), {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      }),
    ),
  ],
};