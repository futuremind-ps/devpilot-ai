import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Query } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';
import { type BodyDto } from './shared';

/** Projects, tasks, comments, dependencies, sprints, milestones, labels, dashboard.
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class ProjectsTasksController {
  constructor(private readonly svc: DevPilotService) {}

  @Post('projects') async createProject(@Headers('authorization') auth: string | undefined, @Body() body: BodyDto) {
    return this.svc.createProject((await this.svc.requireUser(auth)), body ?? {});
  }

  @Get('projects') async listProjects(@Headers('authorization') auth: string | undefined, @Query('workspaceId') workspaceId?: string) {
    return this.svc.listProjects((await this.svc.requireUser(auth)), workspaceId);
  }

  @Get('projects/:id') async getProject(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.getProject((await this.svc.requireUser(auth)), id);
  }

  @Patch('projects/:id') async updateProject(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.updateProject((await this.svc.requireUser(auth)), id, body ?? {});
  }

  @Delete('projects/:id') async deleteProject(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteProject((await this.svc.requireUser(auth)), id);
  }

  @Post('tasks') async createTask(@Headers('authorization') auth: string | undefined, @Body() body: BodyDto) {
    return this.svc.createTask((await this.svc.requireUser(auth)), body ?? {});
  }

  @Get('tasks') async listTasks(@Headers('authorization') auth: string | undefined, @Query() query: Record<string, string | undefined>) {
    return this.svc.listTasks((await this.svc.requireUser(auth)), query.workspaceId, query.projectId, query);
  }

  @Get('tasks/:id') async getTask(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.getTask((await this.svc.requireUser(auth)), id);
  }

  @Post('tasks/:id/move') async moveTask(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.moveTask((await this.svc.requireUser(auth)), id, body ?? {});
  }

  @Post('tasks/:id/comments') async createComment(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createComment((await this.svc.requireUser(auth)), id, body ?? {});
  }

  @Get('tasks/:id/comments') async listComments(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listComments((await this.svc.requireUser(auth)), id);
  }

  @Delete('comments/:id') async deleteComment(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteComment((await this.svc.requireUser(auth)), id);
  }

  @Post('tasks/:id/dependencies') async createDependency(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createDependency((await this.svc.requireUser(auth)), id, body ?? {});
  }

  @Get('tasks/:id/dependencies') async listDependencies(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listDependencies((await this.svc.requireUser(auth)), id);
  }

  @Delete('tasks/:id/dependencies/:dependencyId') async deleteDependency(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Param('dependencyId') dependencyId: string) {
    return this.svc.deleteDependency((await this.svc.requireUser(auth)), id, dependencyId);
  }

  @Post('projects/:id/sprints') async createSprint(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createSprint((await this.svc.requireUser(auth)), id, body ?? {});
  }

  @Get('projects/:id/sprints') async listSprints(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listSprints((await this.svc.requireUser(auth)), id);
  }

  @Patch('sprints/:id') async updateSprint(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.updateSprint((await this.svc.requireUser(auth)), id, body ?? {});
  }

  @Delete('sprints/:id') async deleteSprint(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteSprint((await this.svc.requireUser(auth)), id);
  }

  @Post('projects/:id/milestones') async createMilestone(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createMilestone((await this.svc.requireUser(auth)), id, body ?? {});
  }

  @Get('projects/:id/milestones') async listMilestones(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listMilestones((await this.svc.requireUser(auth)), id);
  }

  @Patch('milestones/:id') async updateMilestone(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.updateMilestone((await this.svc.requireUser(auth)), id, body ?? {});
  }

  @Delete('milestones/:id') async deleteMilestone(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteMilestone((await this.svc.requireUser(auth)), id);
  }

  @Post('workspaces/:id/labels') async createLabel(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createLabel((await this.svc.requireUser(auth)), id, body ?? {});
  }

  @Get('workspaces/:id/labels') async listLabels(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listLabels((await this.svc.requireUser(auth)), id);
  }

  @Patch('labels/:id') async updateLabel(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.updateLabel((await this.svc.requireUser(auth)), id, body ?? {});
  }

  @Delete('labels/:id') async deleteLabel(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteLabel((await this.svc.requireUser(auth)), id);
  }

  @Patch('tasks/:id') async updateTask(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.updateTask((await this.svc.requireUser(auth)), id, body ?? {});
  }

  @Delete('tasks/:id') async deleteTask(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteTask((await this.svc.requireUser(auth)), id);
  }

  @Get('dashboard/summary') async summary(@Headers('authorization') auth: string | undefined, @Query('workspaceId') workspaceId?: string) {
    return this.svc.dashboardSummary((await this.svc.requireUser(auth)), workspaceId);
  }
}
