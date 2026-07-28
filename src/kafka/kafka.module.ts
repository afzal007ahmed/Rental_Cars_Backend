import { Module } from '@nestjs/common';
import { config } from '../../config';
import { Kafka } from 'kafkajs';

@Module({
  providers: [
    {
      provide: 'KAFKA',
      useFactory: () => {
        return new Kafka({
          clientId: 'booking_service',
          ...config.kafka.clientOptions,
        });
      },
    },
    {
      provide: 'KAFKA_PRODUCER',
      inject: ['KAFKA'],
      useFactory: async (kafka: Kafka) => {
        const producer = kafka.producer();
        await producer.connect();
        return producer;
      },
    },
    {
      provide: 'KAFKA_CONSUMER',
      inject: ['KAFKA'],
      useFactory: async (kafka: Kafka) => {
        const consumer = kafka.consumer({
          groupId: 'email_group',
        });
        await consumer.connect();
        return consumer;
      },
    },
  ],
  exports: ['KAFKA_PRODUCER', 'KAFKA_CONSUMER'],
})
export class KafkaModule {}
