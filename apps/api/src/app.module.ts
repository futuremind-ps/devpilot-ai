import { Module } from '@nestjs/common';
import { DOMAIN_CONTROLLERS } from './controllers';
import { DevPilotService } from './devpilot.service';

@Module({ controllers: DOMAIN_CONTROLLERS, providers: [DevPilotService] })
export class AppModule {}
