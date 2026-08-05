import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { config } from './../config/index';
import { ValidationPipe } from '@nestjs/common';
import { Consumer } from 'kafkajs';
import { EmailService } from './email/email.service';
import Redis from 'ioredis';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  const redisClient = app.get<Redis>('REDIS_CLIENT');
  try {
    await redisClient.connect();
  } catch (error) {
    console.error('Failed to connect to Redis:', error);
    await app.close();
    throw error;
  }

  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );

  app.enableCors({
    origin: config.cors.origin,
    credentials: true,
    methods: ['*'],
  });

  const emailHandlers = app.get(EmailService);
  const consumer = app.get<Consumer>('KAFKA_CONSUMER');
  await consumer.subscribe({
    topic: 'booking-completed',
    fromBeginning: false,
  });
  await consumer.run({
    eachMessage: async ({ topic, partition, message }) => {
      const meta = {
        topic,
        partition,
        offset: message.offset,
      };

      switch (topic) {
        case 'booking-completed': {
          emailHandlers.sendBookingConfirmation(
            JSON.parse(message.value!.toString()).booking_id,
            meta,
          );
        }
      }
    },
  });

  await app.listen(config.server.port ?? 3000);
}

void bootstrap();
