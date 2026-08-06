import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  Logger,
  NotAcceptableException,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/sequelize';
import { Op, Sequelize } from 'sequelize';
import { Location } from 'src/location/models/location.model';
import { Vehicle } from 'src/vehicle/models/vehicle.model';
import { RegisteredVehicle } from 'src/vehicle/models/registered-vehicle.model';
import { Bookings } from './models/bookings.model';
import { User } from 'src/user/models/user.model';
import Redis from 'ioredis';
import { getBillableRentalDays } from 'src/utils/pricing';
import { type Producer } from 'kafkajs';
interface UserDataInterface {
  guest: boolean;
  id: string;
  sessionId?: string;
}

interface BookingUpdateInterface {
  vehicle_id?: string;
  start_date?: string;
  end_date?: string;
  guest_name?: string;
  guest_email?: string;
  start_time?: string;
  end_time?: string;
  drop_location_id?: string;
}

@Injectable()
export class BookingsService {
  private readonly logger = new Logger(BookingsService.name);
  constructor(
    @InjectConnection() private readonly sequelize: Sequelize,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    @Inject('KAFKA_PRODUCER') private readonly kafkaProducer: Producer,
  ) {}

  async bookAVehicle(
    locationId: string,
    vehicleId: string,
    startDate: string,
    toDate: string,
    user: UserDataInterface,
    startTime: string,
    endTime: string,
    lock_key: string,
    guestName?: string,
    guestEmail?: string,
    dropLocationId?: string,
  ) {
    // validate lock before opening transaction
    const lock = await this.redis.ttl(lock_key);
    if (lock === -2) {
      throw new GoneException('Session expired. Please go back to checkout.');
    }

    const rawHold = await this.redis.get(lock_key);
    if (!rawHold) {
      throw new GoneException('Session expired. Please go back to checkout.');
    }
    let hold: {
      locationId: string;
      vehicleId: string;
      startDateTime: string;
      endDateTime: string;
      holderId: string;
    };
    try {
      hold = JSON.parse(rawHold) as typeof hold;
    } catch {
      throw new GoneException('Checkout session is invalid. Please try again.');
    }
    const holderId = user.guest ? user.sessionId : user.id;
    if (
      !holderId ||
      hold.holderId !== holderId ||
      hold.locationId !== locationId ||
      hold.vehicleId !== vehicleId ||
      hold.startDateTime !== `${startDate}T${startTime}` ||
      hold.endDateTime !== `${toDate}T${endTime}`
    ) {
      throw new GoneException('Checkout session does not match this booking.');
    }

    const transaction = await this.sequelize.transaction();

    try {
      if (user.guest && (!guestEmail || !guestName)) {
        throw new NotAcceptableException('Please provide name and email.');
      }
      const isLocationExists = await Location.findOne({
        where: { id: locationId },
      });
      if (!isLocationExists) {
        throw new BadRequestException('Location does not exists');
      }
      const isVehicleExists = await Vehicle.findOne({
        where: { id: vehicleId },
      });
      if (!isVehicleExists) {
        throw new BadRequestException('Vehicle does not exists');
      }

      // lock the rows for race conditions
      const allVehicles = await RegisteredVehicle.findAll({
        where: {
          vehicle_id: vehicleId,
          location_id: locationId,
          status: 'available',
        },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });

      const totalUnits = allVehicles.length;

      if (totalUnits === 0) {
        throw new BadRequestException(
          'Vehicle is not available at this location.',
        );
      }

      //all booking which are overlapping
      const allBookings = await Bookings.findAll({
        where: {
          location_id: locationId,
          vehicle_id: vehicleId,
          status: 'inprogress',
          [Op.and]: [
            Sequelize.literal(
              `(start_date::date + start_time::time) <= ('${toDate}'::date + '${endTime}'::time)`,
            ),
            Sequelize.literal(
              `(to_date::date + end_time::time) >= ('${startDate}'::date + '${startTime}'::time)`,
            ),
          ],
        },
        transaction,
      });

      // Count active Redis holds for the same vehicle and overlapping time slot.
      // Do not count this request's hold: it is being converted into this booking.
      const groupKey = `${locationId}:${vehicleId}`;
      const redisGroupLock = await this.redis.smembers(groupKey);

      const requestedStart = new Date(`${startDate}T${startTime}`);
      const requestedEnd = new Date(`${toDate}T${endTime}`);
      let redisLockCount = 0;

      if (redisGroupLock) {
        const arr = redisGroupLock;
        for (let i = 0; i < arr.length; i++) {
          let item: any;
          try {
            item = JSON.parse(arr[i]);
          } catch (e) {
            console.warn(`Removing invalid JSON lock from Redis: ${arr[i]}`);
            await this.redis.srem(groupKey, arr[i]);
            continue;
          }
          
          const existingKey = `${locationId}:${vehicleId}:${item.userId}`;
          const existingValue = await this.redis.get(existingKey);

          if (existingValue) {
            // If the set member is stale/overwritten, clean it up and ignore it
            if (existingValue !== arr[i]) {
              await this.redis.srem(groupKey, arr[i]);
              continue;
            }
            // Skip current request's lock
            if (item.userId === holderId) {
              continue;
            }
            const lockedStart = new Date(
              item.startDateTime || item.starttimedate,
            );
            const lockedEnd = new Date(item.endDateTime || item.endtimedate);
            if (lockedStart <= requestedEnd && lockedEnd >= requestedStart) {
              redisLockCount++;
            }
          } else {
            // Cleanup expired lock from the set
            await this.redis.srem(groupKey, arr[i]);
          }
        }
      }

      if (
        totalUnits <=
        allBookings.length + redisLockCount
      ) {
        throw new ConflictException(
          'This vehicle is not available for the selected time slot.',
        );
      }

      const occupiedVehicleNumbers = allBookings
        .map((b) => b.vehicle_number)
        .filter((n) => !!n);

      const freeVehicles = allVehicles.filter(
        (v) => !occupiedVehicleNumbers.includes(v.vehicle_number),
      );

      if (freeVehicles.length === 0) {
        throw new ConflictException(
          'No physical vehicles of this model are free for the selected time slot.',
        );
      }

      const selectedVehicle =
        freeVehicles[Math.floor(Math.random() * freeVehicles.length)];
      const assignedVehicleNumber =
        selectedVehicle.vehicle_number ||
        selectedVehicle.getDataValue('vehicle_number');

      const days = getBillableRentalDays(startDate, startTime, toDate, endTime);

      const totalPrice = days * isVehicleExists.dataValues.price;

      const booking = await Bookings.create(
        {
          total_price: totalPrice,
          location_id: locationId,
          vehicle_id: vehicleId,
          to_date: toDate,
          start_date: startDate,
          ...(user.guest && {
            guest_name: guestName,
            guest_email: guestEmail,
          }),
          ...(!user.guest && { user_id: user.id }),
          ...(dropLocationId && { drop_location_id: dropLocationId }),
          status: 'inprogress',
          start_time: startTime,
          end_time: endTime,
          vehicle_price: isVehicleExists.dataValues.price,
          vehicle_number: assignedVehicleNumber,
        },
        { transaction },
      );
      await transaction.commit();
      
      try {
        await this.redis.del(lock_key);
        if (rawHold) {
          await this.redis.srem(groupKey, rawHold);
        }
      } catch (redisError) {
        console.error('Failed to clean up Redis lock keys after successful booking:', redisError);
      }

      try {
        await this.kafkaProducer.send({
          topic: 'booking-completed',
          messages: [
            {
              value: JSON.stringify({
                booking_id: booking.dataValues.id,
              }),
            },
          ],
        });
      } catch (kafkaError) {
        console.error('Failed to send booking-completed Kafka message:', kafkaError);
      }

      return {
        success: true,
        id: booking.dataValues.id,
      };
    } catch (error) {
      try {
        await this.redis.del(lock_key);
        if (rawHold) {
          await this.redis.srem(`${locationId}:${vehicleId}`, rawHold);
        }
      } catch (redisCleanupError) {
        console.error('Failed to release Redis locks during rollback cleanup:', redisCleanupError);
      }
      await transaction.rollback();
      throw error;
    }
  }
  async getABooking(userId: string, id: string) {
    const isBookingExists = await Bookings.findOne({
      where: { id: id },
      include: [
        { model: Location, as: 'pickupLocation' },
        { model: Location, as: 'dropLocation' },
        { model: Vehicle },
        { model: User },
      ],
    });
    if (!isBookingExists) {
      throw new NotFoundException('Booking not found.');
    }
    if (isBookingExists.dataValues.user_id !== userId) {
      throw new ForbiddenException('You are not allowed to view this booking.');
    }
    return isBookingExists;
  }
  async getAllBookingsOfAUser(id: string) {
    const isUserExists = await User.findOne({
      where: { id: id, guest: false },
    });
    if (!isUserExists) {
      throw new NotFoundException('User not found.');
    }
    const bookings = await Bookings.findAll({
      where: { user_id: id },
      include: [
        { model: Location, as: 'pickupLocation' },
        { model: Location, as: 'dropLocation' },
        { model: Vehicle },
        { model: User, attributes: ['name', 'email', 'id', 'guest'] },
      ],
    });
    return bookings;
  }
  async cancelBooking(userId: string, id: string) {
    const isBookingExists = await Bookings.findOne({ where: { id: id } });
    if (!isBookingExists) {
      throw new NotFoundException('Booking not found');
    }
    if (isBookingExists.dataValues.user_id !== userId) {
      throw new ForbiddenException(
        'You are not allowed to cancel this booking.',
      );
    }
    if (
      isBookingExists.dataValues.status === 'cancelled' ||
      isBookingExists.dataValues.status === 'completed'
    ) {
      throw new ConflictException('Booking is already cancelled/completed.');
    }
    await Bookings.update(
      { status: 'cancelled' },
      { where: { id: id, user_id: userId } },
    );

    return {
      success: true,
    };
  }
  async updateBookingBytId(
    user: UserDataInterface,
    id: string,
    data: BookingUpdateInterface,
  ) {
    const transaction = await this.sequelize.transaction();
    try {
      const isBookingExists = await Bookings.findOne({
        where: { id: id, user_id: user.id, status: 'inprogress' },
        transaction,
      });
      if (!isBookingExists) {
        throw new NotFoundException(
          'Booking not found/ Booking is not of this user or not in inprogress.',
        );
      }

      const booking = isBookingExists.dataValues;

      const effectiveStartDate = data.start_date ?? booking.start_date;
      const effectiveEndDate = data.end_date ?? booking.to_date;
      const effectiveStartTime = data.start_time ?? booking.start_time;
      const effectiveEndTime = data.end_time ?? booking.end_time;

      if (new Date(booking.start_date) <= new Date()) {
        throw new BadRequestException(
          'This booking has already started and cannot be modified.',
        );
      }

      if (data.start_date && new Date(data.start_date) <= new Date()) {
        throw new BadRequestException('start_date must be in the future.');
      }

      if (
        new Date(`${effectiveStartDate}T${effectiveStartTime}`) >=
        new Date(`${effectiveEndDate}T${effectiveEndTime}`)
      ) {
        throw new BadRequestException('start_date must be before end_date.');
      }

      const allVehicles = await RegisteredVehicle.findAll({
        where: {
          vehicle_id: booking.vehicle_id,
          location_id: booking.location_id,
          status: 'available',
        },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });

      const totalUnits = allVehicles.length;

      if (totalUnits === 0) {
        throw new BadRequestException(
          'No physical vehicles are registered/available at this location.',
        );
      }

      const overlappingBookings = await Bookings.findAll({
        where: {
          id: { [Op.ne]: id },
          location_id: booking.location_id,
          vehicle_id: booking.vehicle_id,
          status: 'inprogress',
          [Op.and]: [
            Sequelize.literal(
              `(start_date::date + start_time::time) <= ('${effectiveEndDate}'::date + '${effectiveEndTime}'::time)`,
            ),
            Sequelize.literal(
              `(to_date::date + end_time::time) >= ('${effectiveStartDate}'::date + '${effectiveStartTime}'::time)`,
            ),
          ],
        },
        transaction,
      });

      if (totalUnits <= overlappingBookings.length) {
        throw new ConflictException(
          'No units available for the updated time slot.',
        );
      }



      const occupiedVehicleNumbers = overlappingBookings
        .map((b) => b.vehicle_number)
        .filter((n) => !!n);

      const freeVehicles = allVehicles.filter(
        (v) => !occupiedVehicleNumbers.includes(v.vehicle_number),
      );

      if (freeVehicles.length === 0) {
        throw new ConflictException(
          'No physical vehicles of this model are free for the selected time slot.',
        );
      }

      // Check if current vehicle is still free
      const currentVehicleNumber = booking.vehicle_number;
      let newVehicleNumber = currentVehicleNumber;

      const isCurrentVehicleFree = freeVehicles.some(
        (v) =>
          (v.vehicle_number || v.getDataValue('vehicle_number')) ===
          currentVehicleNumber,
      );

      if (!isCurrentVehicleFree) {
        // If not free, find a new one
        const selectedVehicle =
          freeVehicles[Math.floor(Math.random() * freeVehicles.length)];
        newVehicleNumber =
          selectedVehicle.vehicle_number ||
          selectedVehicle.getDataValue('vehicle_number');
      }

      const days = getBillableRentalDays(
        effectiveStartDate,
        effectiveStartTime,
        effectiveEndDate,
        effectiveEndTime,
      );
      const totalPrice = days * booking.vehicle_price;

      await Bookings.update(
        {
          ...data,
          to_date: data.end_date,
          total_price: totalPrice,
          vehicle_number: newVehicleNumber,
        },
        {
          where: { id: id, user_id: user.id },
          transaction,
        },
      );

      await transaction.commit();
      return { success: true };
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }
}
