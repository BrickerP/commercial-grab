import { IntelController } from './intel.controller';
import { IntelJobsService } from './intel-jobs.service';
import { IntelService } from './intel.service';
import { IntelStore } from './intel.store';

export const INTEL_PROVIDERS = [IntelStore, IntelService, IntelJobsService];
export const INTEL_CONTROLLERS = [IntelController];
