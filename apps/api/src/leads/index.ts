import { DiscoveryService } from '../discovery/discovery.service';
import { DiscoveryRequests } from '../discovery/requests.service';
import { LeadEnrichService } from './lead-enrich.service';
import { LeadJudgeService } from './lead-judge.service';
import { LeadStore } from './lead.store';
import { LeadsController } from './leads.controller';
import { LeadsService } from './leads.service';

import { OutreachController } from './outreach.controller';
import { BuyerInquiry } from './buyer-inquiry.service';
import { BuyerResearch } from './outreach.research';
import { OutreachService } from './outreach.service';
import { OutreachStore } from './outreach.store';

export const LEADS_PROVIDERS = [DiscoveryService, DiscoveryRequests, BuyerInquiry, BuyerResearch, OutreachStore, OutreachService, LeadStore, LeadEnrichService, LeadJudgeService, LeadsService];
export const LEADS_CONTROLLERS = [LeadsController, OutreachController];
