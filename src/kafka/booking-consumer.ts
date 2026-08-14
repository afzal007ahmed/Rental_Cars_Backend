import { Consumer } from 'kafkajs';
import { EmailService } from '../email/email.service';

interface KafkaMeta {
  topic: string;
  partition: number;
  offset: string;
}

export async function startBookingConsumer(
  consumer: Consumer,
  emailService: EmailService,
): Promise<void> {
  await consumer.subscribe({
    topic: 'booking-completed',
    fromBeginning: false,
  });

  await consumer.run({
    eachMessage: async ({ topic, partition, message }) => {
      try {
        const meta: KafkaMeta = {
          topic,
          partition,
          offset: message.offset,
        };

        switch (topic) {
          case 'booking-completed': {
            if (!message.value) {
              console.warn('Received empty message value on booking-completed');
              break;
            }
            const payload = JSON.parse(message.value.toString());
            await emailService.sendBookingConfirmation(payload.booking_id, meta);
            break;
          }
        }
      } catch (error) {
        console.error('Error processing Kafka message in consumer:', error);
      }
    },
  });
}
