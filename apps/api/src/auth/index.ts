import { AuthController } from './auth.controller';
import { MembersService } from './members.service';

export const AUTH_PROVIDERS = [MembersService];
export const AUTH_CONTROLLERS = [AuthController];
