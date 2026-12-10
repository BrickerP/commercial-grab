import { LeadJudgeService } from './lead-judge.service';
import { LeadStore } from './lead.store';
import { LeadsController } from './leads.controller';
import { LeadsService } from './leads.service';

export const LEADS_PROVIDERS = [LeadStore, LeadJudgeService, LeadsService];
export const LEADS_CONTROLLERS = [LeadsController];
