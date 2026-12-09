import { ComponentFixture, TestBed } from '@angular/core/testing';
import { RouteDashboard } from './route-dashboard';

describe('RouteDashboard', () => {
  let component: RouteDashboard;
  let fixture: ComponentFixture<RouteDashboard>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [RouteDashboard],
    }).compileComponents();

    fixture = TestBed.createComponent(RouteDashboard);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});
