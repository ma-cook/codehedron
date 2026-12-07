import { registerGraphTools } from './graph.js';
import { registerPlanTools } from './plans.js';
import { registerScanTools } from './scans.js';

// Central tool registry — every tool runs as the authenticated API-key user.
export function registerCodehedronTools(server, user) {
  registerGraphTools(server, user);
  registerPlanTools(server, user);
  registerScanTools(server, user);
}
