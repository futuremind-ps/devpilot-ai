// Phase 10: domain controllers split from the former 212-route
// DevPilotController. Route paths/methods/shapes preserved verbatim.
import { HealthController } from './health.controller';
import { AdminController } from './admin.controller';
import { AuthController } from './auth.controller';
import { WorkspacesController } from './workspaces.controller';
import { ProjectsTasksController } from './projects-tasks.controller';
import { IntegrationsController } from './integrations.controller';
import { AiController } from './ai.controller';
import { SecurityMonitoringController } from './security-monitoring.controller';
import { CrmBillingController } from './crm-billing.controller';
import { ChatNotificationsController } from './chat-notifications.controller';
import { AutomationReportsController } from './automation-reports.controller';
import { WebhooksController } from './webhooks.controller';
import { FilesController } from './files.controller';

export const DOMAIN_CONTROLLERS = [
  HealthController,
  AdminController,
  AuthController,
  WorkspacesController,
  ProjectsTasksController,
  IntegrationsController,
  AiController,
  SecurityMonitoringController,
  CrmBillingController,
  ChatNotificationsController,
  AutomationReportsController,
  WebhooksController,
  FilesController,
];

export { HealthController } from './health.controller';
export { AdminController } from './admin.controller';
export { AuthController } from './auth.controller';
export { WorkspacesController } from './workspaces.controller';
export { ProjectsTasksController } from './projects-tasks.controller';
export { IntegrationsController } from './integrations.controller';
export { AiController } from './ai.controller';
export { SecurityMonitoringController } from './security-monitoring.controller';
export { CrmBillingController } from './crm-billing.controller';
export { ChatNotificationsController } from './chat-notifications.controller';
export { AutomationReportsController } from './automation-reports.controller';
export { WebhooksController } from './webhooks.controller';
export { FilesController } from './files.controller';
