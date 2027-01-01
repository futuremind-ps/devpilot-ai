import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Query } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';
import { type BodyDto } from './shared';

/** CRM, client portal, billing/subscriptions/invoices/payments.
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class CrmBillingController {
  constructor(private readonly svc: DevPilotService) {}

  // Phase 6: CRM + client portal + billing + reports (business service)
  @Post('workspaces/:id/crm/clients') async createClient(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createClient(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('workspaces/:id/crm/clients') async listClients(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listClients(await this.svc.requireUser(auth), id);
  }

  @Get('crm/clients/:id') async getClient(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.getClient(await this.svc.requireUser(auth), id);
  }

  @Patch('crm/clients/:id') async updateClient(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateClient(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Delete('crm/clients/:id') async deleteClient(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteClient(await this.svc.requireUser(auth), id);
  }

  @Post('crm/clients/:id/contacts') async createContact(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createContact(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('crm/clients/:id/contacts') async listContacts(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listContacts(await this.svc.requireUser(auth), id);
  }

  @Delete('crm/contacts/:id') async deleteContact(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteContact(await this.svc.requireUser(auth), id);
  }

  @Post('workspaces/:id/crm/leads') async createLead(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createLead(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('workspaces/:id/crm/leads') async listLeads(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listLeads(await this.svc.requireUser(auth), id);
  }

  @Patch('crm/leads/:id') async updateLead(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateLead(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Delete('crm/leads/:id') async deleteLead(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteLead(await this.svc.requireUser(auth), id);
  }

  @Post('workspaces/:id/crm/opportunities') async createOpportunity(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createOpportunity(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('workspaces/:id/crm/opportunities') async listOpportunities(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listOpportunities(await this.svc.requireUser(auth), id);
  }

  @Patch('crm/opportunities/:id') async updateOpportunity(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateOpportunity(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Delete('crm/opportunities/:id') async deleteOpportunity(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteOpportunity(await this.svc.requireUser(auth), id);
  }

  @Post('workspaces/:id/crm/proposals') async createProposal(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createProposal(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('workspaces/:id/crm/proposals') async listProposals(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listProposals(await this.svc.requireUser(auth), id);
  }

  @Get('crm/proposals/:id') async getProposal(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.getProposal(await this.svc.requireUser(auth), id);
  }

  @Patch('crm/proposals/:id') async updateProposal(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateProposal(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Delete('crm/proposals/:id') async deleteProposal(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteProposal(await this.svc.requireUser(auth), id);
  }

  @Post('crm/proposals/:id/accept') async acceptProposal(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.acceptProposal(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Post('workspaces/:id/crm/follow-ups') async createFollowUp(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createFollowUp(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('workspaces/:id/crm/follow-ups') async listFollowUps(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listFollowUps(await this.svc.requireUser(auth), id);
  }

  @Patch('crm/follow-ups/:id') async updateFollowUp(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateFollowUp(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Delete('crm/follow-ups/:id') async deleteFollowUp(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteFollowUp(await this.svc.requireUser(auth), id);
  }

  @Get('workspaces/:id/crm/report') async crmReport(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.crmReport(await this.svc.requireUser(auth), id);
  }

  @Get('workspaces/:id/portal/projects') async portalProjects(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Query('clientId') clientId?: string) {
    return this.svc.business.portalProjects(await this.svc.requireUser(auth), id, clientId);
  }

  @Get('portal/projects/:id') async portalProject(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.portalProject(await this.svc.requireUser(auth), id);
  }

  @Post('portal/projects/:id/requests') async portalRequest(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.portalRequest(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Post('portal/milestones/:id/approve') async portalApproveMilestone(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.portalApproveMilestone(await this.svc.requireUser(auth), id);
  }

  @Get('workspaces/:id/portal/invoices') async portalInvoices(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Query('clientId') clientId?: string) {
    return this.svc.business.portalInvoices(await this.svc.requireUser(auth), id, clientId);
  }

  @Get('workspaces/:id/billing/plans') async listPlans(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listPlans(await this.svc.requireUser(auth), id);
  }

  @Post('workspaces/:id/billing/plans') async createPlan(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createPlan(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Patch('billing/plans/:id') async updatePlan(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updatePlan(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Delete('billing/plans/:id') async deletePlan(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deletePlan(await this.svc.requireUser(auth), id);
  }

  @Get('workspaces/:id/billing/subscription') async getSubscription(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.getSubscription(await this.svc.requireUser(auth), id);
  }

  @Post('workspaces/:id/billing/subscribe') async subscribe(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.subscribe(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Post('workspaces/:id/billing/subscription/change') async changeSubscription(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.changeSubscription(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Post('workspaces/:id/billing/subscription/cancel') async cancelSubscription(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.cancelSubscription(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('workspaces/:id/billing/coupons') async listCoupons(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listCoupons(await this.svc.requireUser(auth), id);
  }

  @Post('workspaces/:id/billing/coupons') async createCoupon(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createCoupon(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Delete('billing/coupons/:id') async deleteCoupon(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteCoupon(await this.svc.requireUser(auth), id);
  }

  @Get('workspaces/:id/billing/invoices') async listInvoices(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listInvoices(await this.svc.requireUser(auth), id);
  }

  @Post('workspaces/:id/billing/invoices') async createInvoice(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createInvoice(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('billing/invoices/:id') async getInvoice(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.getInvoice(await this.svc.requireUser(auth), id);
  }

  @Patch('billing/invoices/:id') async updateInvoice(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateInvoice(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Post('billing/invoices/:id/payments') async recordPayment(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.recordPayment(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('workspaces/:id/billing/payments') async listPayments(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listPayments(await this.svc.requireUser(auth), id);
  }

  @Post('workspaces/:id/billing/checkout') async billingCheckout(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.checkout(await this.svc.requireUser(auth), id, body ?? {});
  }
}
