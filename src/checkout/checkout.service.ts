import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
} from '@nestjs/common';
import Redis from 'ioredis';
import { Op, Sequelize } from 'sequelize';
import { RegisteredVehicle } from 'src/vehicle/models/registered-vehicle.model';
import { Bookings } from 'src/bookings/models/bookings.model';
import { Images } from 'src/images/models/image.model';
import { Location } from 'src/location/models/location.model';
import { Vehicle } from 'src/vehicle/models/vehicle.model';
import { getBillableRentalDays } from 'src/utils/pricing';

interface UserDataInterface {
  guest: boolean;
  id?: string;
  sessionId?: string;
}

@Injectable()
export class CheckoutService {
  constructor(@Inject('REDIS_CLIENT') private readonly redis: Redis) {}

  async checkoutDetails(
    locationId: string,
    vehicleId: string,

    startDateStr: string,
    toDateStr: string,
    startTime: string,
    endTime: string,
    user?: UserDataInterface,
  ) {
    const isLocationExists = await Location.findOne({
      where: { id: locationId },
    });
    if (!isLocationExists) {
      throw new BadRequestException('Location not found');
    }

    const vehicle = await Vehicle.findOne({
      where: { id: vehicleId },
      include: [Images],
    });
    if (!vehicle) {
      throw new BadRequestException('Vehicle not found');
    }

    const totalUnits = await RegisteredVehicle.count({
      where: {
        vehicle_id: vehicleId,
        location_id: locationId,
        status: 'available',
      },
    });

    if (totalUnits === 0) {
      throw new BadRequestException(
        'Vehicle is not available at this location.',
      );
    }

    const costOfVehicle = vehicle.dataValues.price;

    const days = getBillableRentalDays(
      startDateStr,
      startTime,
      toDateStr,
      endTime,
    );

    const checkoutResponseData = {
      location_id: locationId,
      vehicle_id: vehicleId,
      units: totalUnits,
      vehicle: vehicle.dataValues,
    };

    const holderId = user?.guest ? user.sessionId : user?.id;
    const newKey = `${locationId}:${vehicleId}:${holderId}`;
    let existingValueForUser = await this.redis.get(newKey);
    if (existingValueForUser) {
      const remainingTtl = await this.redis.ttl(newKey);
      if (remainingTtl > 0) {
        return {
          data: {
            ...checkoutResponseData,
            pickup: isLocationExists.dataValues,
          },
          lock_key: newKey,
          lock_expires_at: new Date(Date.now() + remainingTtl * 1000).toISOString(),
          total_amount: days * costOfVehicle,
        };
      }
    }

    // count overlapping bookings
    const overlappingBookings = await Bookings.findAll({
      where: {
        location_id: locationId,
        vehicle_id: vehicleId,
        status: 'inprogress',
        [Op.and]: [
          Sequelize.literal(
            `(start_date::date + start_time::time) <= ('${toDateStr}'::date + '${endTime}'::time)`,
          ),
          Sequelize.literal(
            `(to_date::date + end_time::time) >= ('${startDateStr}'::date + '${startTime}'::time)`,
          ),
        ],
      },
    });

    const requestedStart = new Date(`${startDateStr}T${startTime}`);
    const requestedEnd = new Date(`${toDateStr}T${endTime}`);
    const groupKey = `${locationId}:${vehicleId}`;

    // count overlapping Redis locks
    let redisLockCount = 0;
    const redisGroupLock = await this.redis.smembers(groupKey);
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
          //check the value is valid or not
          if (existingValue !== arr[i]) {
            await this.redis.srem(groupKey, arr[i]);
            continue;
          }
          // Skip if this is the current user's own lock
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
          await this.redis.srem(groupKey, arr[i]);
        }
      }
    }

    //check if slot is full
    if (overlappingBookings.length + redisLockCount >= totalUnits) {
      throw new ConflictException('No units available for this time slot.');
    }

    //set new lock with 5 min TTL
    existingValueForUser = await this.redis.get(newKey);
    if (existingValueForUser) {
      await this.redis.srem(groupKey, existingValueForUser);
    }
    const value = JSON.stringify({
      userId: holderId,
      vechildeId: vehicleId,
      locationId,
      starttimedate: `${startDateStr}T${startTime}`,
      endtimedate: `${toDateStr}T${endTime}`,
      // Keep existing fields for backward compatibility
      holderId,
      vehicleId,
      startDateTime: `${startDateStr}T${startTime}`,
      endDateTime: `${toDateStr}T${endTime}`,
    });
    await this.redis.set(newKey, value, 'EX', 300);
    await this.redis.sadd(groupKey, value);

    return {
      data: {
        ...checkoutResponseData,
        pickup: isLocationExists.dataValues,
      },
      lock_key: newKey,
      lock_expires_at: new Date(Date.now() + 300 * 1000).toISOString(),
      total_amount: days * costOfVehicle,
    };
  }

  async releaseLock(lockKey: string) {
    if (!lockKey) {
      return { success: true };
    }
    const rawHold = await this.redis.get(lockKey);
    await this.redis.del(lockKey);
    if (rawHold) {
      try {
        const hold = JSON.parse(rawHold);
        const groupKey = `${hold.locationId}:${hold.vehicleId}`;
        await this.redis.srem(groupKey, rawHold);
      } catch (error) {
        console.error(error);
      }
    }
    return { success: true };
  }
}
