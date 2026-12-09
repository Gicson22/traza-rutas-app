import { Component } from '@angular/core';
import { RouteDashboardComponent } from './components/route-dashboard/route-dashboard';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouteDashboardComponent],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {}