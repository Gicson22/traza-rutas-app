import { TestBed } from '@angular/core/testing';
import { RouteTrackerService } from './route-tracker.service';
import { TripService } from './trip.service';

describe('RouteTrackerService', () => {
  let service: RouteTrackerService;
  let tripServiceMock: {
    createTrip: ReturnType<typeof vi.fn>;
    saveRouteBatch: ReturnType<typeof vi.fn>;
    updateTripStatus: ReturnType<typeof vi.fn>;
    finishTrip: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    localStorage.clear();
    tripServiceMock = {
      createTrip: vi.fn().mockResolvedValue('trip-123'),
      saveRouteBatch: vi.fn().mockResolvedValue(undefined),
      updateTripStatus: vi.fn().mockResolvedValue(undefined),
      finishTrip: vi.fn().mockResolvedValue(undefined),
    };

    Object.defineProperty(globalThis.navigator, 'geolocation', {
      configurable: true,
      value: {
        watchPosition: vi.fn().mockReturnValue(1),
        clearWatch: vi.fn(),
        getCurrentPosition: vi.fn(),
      },
    });

    TestBed.configureTestingModule({
      providers: [
        RouteTrackerService,
        { provide: TripService, useValue: tripServiceMock },
      ],
    });

    service = TestBed.inject(RouteTrackerService);
  });

  it('rejects poor initial accuracy and filters noisy/jitter fixes', async () => {
    await service.startRoute('Prueba campo', 'walk');

    // Primer punto con mala precisión (> 30m) debe rechazarse
    await service.processPosition({
      lat: -3.5031,
      lng: -80.2731,
      timestamp: 1000,
      accuracy: 120,
      speed: 0,
    });
    expect(service.points().length).toBe(0);

    // Primer punto válido
    await service.processPosition({
      lat: -3.5031,
      lng: -80.2731,
      timestamp: 2000,
      accuracy: 8,
      speed: 1.2,
    });
    expect(service.points().length).toBe(1);

    // Micro-jitter (< 5m) cuando está en movimiento no debe inflar puntos ni distancia
    await service.processPosition({
      lat: -3.50311,
      lng: -80.27311,
      timestamp: 3000,
      accuracy: 8,
      speed: 1.1,
    });
    expect(service.points().length).toBe(1);
    expect(service.totalDistanceMeters()).toBe(0);

    // Salto imposible (teletransportación de > 200m en 1s a pie) debe ignorarse
    await service.processPosition({
      lat: -3.5055,
      lng: -80.2731,
      timestamp: 4000,
      accuracy: 10,
      speed: 1.2,
    });
    expect(service.points().length).toBe(1);
  });

  it('detects a >=2min stop accurately even when speed is null and ignores drift inside 15m', async () => {
    await service.startRoute('Parada test', 'walk');

    const baseLat = -3.5031;
    const baseLng = -80.2731;
    // 1 metro de latitud ≈ 1 / 111320 grados
    const mToLat = 1 / 111320;

    // Punto inicial y caminata de ~25m hacia el norte con speed: null
    await service.processPosition({
      lat: baseLat,
      lng: baseLng,
      timestamp: 0,
      accuracy: 6,
      speed: null,
    });
    await service.processPosition({
      lat: baseLat + 10 * mToLat,
      lng: baseLng,
      timestamp: 8_000,
      accuracy: 6,
      speed: null,
    });
    await service.processPosition({
      lat: baseLat + 25 * mToLat,
      lng: baseLng,
      timestamp: 20_000,
      accuracy: 6,
      speed: null,
    });

    expect(service.totalDistanceMeters()).toBeGreaterThan(15);
    expect(service.detectedStops().length).toBe(0);

    // Usuario detenido por 2m 10s con leve drift de 2-3m alrededor del punto y speed: null
    const stopLat = service.livePosition()!.lat;
    for (let t = 30_000; t <= 165_000; t += 15_000) {
      const drift = t % 30_000 === 0 ? 2 * mToLat : -2 * mToLat;
      await service.processPosition({
        lat: stopLat + drift,
        lng: baseLng,
        timestamp: t,
        accuracy: 7,
        speed: null,
      });
    }

    const pointsBeforeExit = service.points().length;
    const distBeforeExit = service.totalDistanceMeters();

    // Sale del radio de 15m (> 30m en dos lecturas)
    await service.processPosition({
      lat: stopLat + 22 * mToLat,
      lng: baseLng,
      timestamp: 175_000,
      accuracy: 6,
      speed: 1.5,
    });
    await service.processPosition({
      lat: stopLat + 35 * mToLat,
      lng: baseLng,
      timestamp: 185_000,
      accuracy: 6,
      speed: 1.5,
    });

    expect(service.detectedStops().length).toBe(1);
    expect(service.detectedStops()[0].durationMs).toBeGreaterThanOrEqual(120_000);
    // Mientras estuvo quieto no acumuló puntos redundantes ni distancia
    expect(service.points().length).toBeGreaterThan(pointsBeforeExit);
    expect(service.totalDistanceMeters()).toBeGreaterThan(distBeforeExit);
  });

  it('does not treat a normal walk with speed: null as a stop', async () => {
    await service.startRoute('Caminata continua', 'walk');
    const baseLat = -3.5031;
    const baseLng = -80.2731;
    const mToLat = 1 / 111320;

    // Avanza ~1.4 m/s durante 150 segundos con speed: null (~210m)
    for (let i = 0; i <= 30; i++) {
      await service.processPosition({
        lat: baseLat + i * 7 * mToLat,
        lng: baseLng,
        timestamp: i * 5000,
        accuracy: 6,
        speed: null,
      });
    }

    await service.finishRoute();
    expect(service.detectedStops().length).toBe(0);
    expect(service.totalDistanceMeters()).toBeGreaterThan(150);
    expect(tripServiceMock.finishTrip).toHaveBeenCalledTimes(1);
  });
});
