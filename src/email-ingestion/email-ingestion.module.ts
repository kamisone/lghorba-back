import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DlqModule } from '../dlq/dlq.module';
import { IngestedEmail } from './entities/ingested-email.entity';
import { Car } from '../cars/car.entity';
import { BookingsModule } from '../bookings/bookings.module';
import { CommerceModule } from '../commerce/commerce.module';
import { DateTimeModule } from '../date-time/date-time.module';
import { EmailFailureAlertService } from './email-failure-alert.service';
import { EmailIngestionService, EMAIL_INGESTION_QUEUE } from './email-ingestion.service';
import { EmailIngestionProcessor } from './email-ingestion.processor';
import { EmailIngestionAdminController } from './email-ingestion-admin.controller';
import { ImapPollerService } from './imap-poller.service';
import { TuroEmailParser } from './parsers/turo-email-parser';
import { GetaroundEmailParser } from './parsers/getaround-email-parser';

@Module({
  imports: [
    TypeOrmModule.forFeature([IngestedEmail, Car]),
    BullModule.registerQueue({ name: EMAIL_INGESTION_QUEUE }),
    DlqModule,
    BookingsModule,
    CommerceModule,
    DateTimeModule,
  ],
  controllers: [EmailIngestionAdminController],
  providers: [
    EmailIngestionService,
    EmailFailureAlertService,
    EmailIngestionProcessor,
    ImapPollerService,
    TuroEmailParser,
    GetaroundEmailParser,
  ],
  exports: [EmailIngestionService],
})
export class EmailIngestionModule {}
