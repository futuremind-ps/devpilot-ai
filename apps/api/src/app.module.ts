import { Module } from '@nestjs/common';
import { DevPilotController } from './devpilot.controller';
import { DevPilotService } from './devpilot.service';

@Module({ controllers: [DevPilotController], providers: [DevPilotService] })
export class AppModule {}
