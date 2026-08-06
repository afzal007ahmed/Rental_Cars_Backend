import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Location } from './models/location.model';
import { literal, Op } from 'sequelize';
import { RegisteredVehicle } from 'src/vehicle/models/registered-vehicle.model';
import { Vehicle } from 'src/vehicle/models/vehicle.model';
import { Bookings } from 'src/bookings/models/bookings.model';
import { Images } from 'src/images/models/image.model';
import Redis from 'ioredis';

const LOCATION_RANGE_KM = 50;
const LOCATION_RANGE_CACHE_TTL_SECONDS = 60 * 10;

function findDistanceQuery(long: number, lat: number) {
  return ` (
            6371 * acos(
              cos(radians(${lat}))
              * cos(radians(lat))
              * cos(radians(long) - radians(${long}))
              + sin(radians(${lat}))
              * sin(radians(lat))
            )
          )`;
}

@Injectable()
export class LocationService {
  constructor(@Inject('REDIS_CLIENT') private readonly redis: Redis) {}
  async getAllLocations() {
    return await Location.findAll();
  }
  async findLocationInTheRange(long: number, lat: number) {
    const cacheKey = this.getLocationRangeCacheKey(lat, long);
    const cachedLocations = await this.redis.get(cacheKey);

    if (cachedLocations) {
      return JSON.parse(cachedLocations);
    }

    const distanceQuery = findDistanceQuery(long, lat);
    const locationsDataInRange = await Location.findAll({
      attributes: {
        include: [[literal(distanceQuery), 'distance']],
      },
      where: literal(`${distanceQuery} <= ${LOCATION_RANGE_KM}`),
      order: literal('distance ASC'),
    });
    const plainLocationsDataInRange = locationsDataInRange.map((location) =>
      location.get({ plain: true }),
    );

    await this.redis.set(
      cacheKey,
      JSON.stringify(plainLocationsDataInRange),
      'EX',
      LOCATION_RANGE_CACHE_TTL_SECONDS,
    );

    return plainLocationsDataInRange;
  }

  private getLocationRangeCacheKey(lat: number, long: number) {
    return `locations:range:${lat}:${long}`;
  }

  async findVehiclesAtALocation(
    locationId: string,
    startDate: string,
    toDate: string,
    start_time: string,
    end_time: string,
  ) {
    const isLocationPresent = await Location.findOne({
      where: { id: locationId },
    });

    //location check
    if (!isLocationPresent) {
      throw new NotFoundException('Location not found');
    }

    const registeredVehicles = await RegisteredVehicle.findAll({
      where: { location_id: locationId, status: 'available' },
      include: [{ model: Vehicle }],
    });

    const vehiclesGrouped: Record<string, { vehicle_id: string, location_id: string, units: number, vehicle: any }> = {};

    for (const rv of registeredVehicles) {
      const val = rv.dataValues;
      if (!vehiclesGrouped[val.vehicle_id]) {
        vehiclesGrouped[val.vehicle_id] = {
          location_id: locationId,
          vehicle_id: val.vehicle_id,
          units: 0,
          vehicle: val.vehicle,
        };
      }
      vehiclesGrouped[val.vehicle_id].units++;
    }

    const vehiclesData = Object.values(vehiclesGrouped);

    const allVehicleIds = Object.keys(vehiclesGrouped);
    const bookings = await Bookings.findAll({
      where: {
        location_id: locationId,
        vehicle_id: { [Op.in]: allVehicleIds },
        status: 'inprogress',
      },
    });

    const allHoldBookings: string[] = [];

    for (const vid of allVehicleIds) {
      const pattern = `${locationId}:${vid}:*`;
      let cursor = '0';
      do {
        const [nextCursor, keys] = await this.redis.scan(
          cursor,
          'MATCH',
          pattern,
          'COUNT',
          100,
        );
        cursor = nextCursor;
        allHoldBookings.push(...keys);
      } while (cursor !== '0');
    }

    const unitsBookedPerVehicle = bookings.reduce(
      (first, second) => {
        second = second.dataValues;

        if (!first[second.vehicle_id]) {
          first[second.vehicle_id] = 0;
        }
        const existingStart = new Date(
          `${second.start_date}T${second.start_time}`,
        );
        const existingEnd = new Date(`${second.to_date}T${second.end_time}`);
        const requestedStart = new Date(`${startDate}T${start_time}`);
        const requestedEnd = new Date(`${toDate}T${end_time}`);

        if (existingStart <= requestedEnd && existingEnd >= requestedStart) {
          first[second.vehicle_id]++;
        }

        return first;
      },
      {} as Record<string, number>,
    );

    // count redis locked timeslots that overlap with the requested range
    const requestedStart = new Date(`${startDate}T${start_time}`);
    const requestedEnd = new Date(`${toDate}T${end_time}`);

    for (const key of allHoldBookings) {
      const raw = await this.redis.get(key);
      if (!raw) continue;
      const { startDateTime, endDateTime, vehicleId } = JSON.parse(raw);
      const lockedStart = new Date(startDateTime);
      const lockedEnd = new Date(endDateTime);
      if (lockedStart <= requestedEnd && lockedEnd >= requestedStart) {
        unitsBookedPerVehicle[vehicleId] =
          (unitsBookedPerVehicle[vehicleId] || 0) + 1;
      }
    }

    const vehicleImages = await Images.findAll({
      where: { vehicle_id: { [Op.in]: allVehicleIds } },
    });
    const vehicleImageMap = vehicleImages.reduce((first, second) => {
      second = second.dataValues;
      if (!first[second.vehicle_id]) {
        first[second.vehicle_id] = [];
      }
      first[second.vehicle_id].push(second.image);
      return first;
    }, {});
    const finalData = vehiclesData.map((vehicle) => {
      const data: any = { ...vehicle };
      const available_units =
        vehicle.units - (unitsBookedPerVehicle[vehicle.vehicle_id] || 0);
      data.status = available_units > 0 ? 'available' : 'sold_out';
      data.available_units = available_units;
      return data;
    });

    return { data: finalData, images: vehicleImageMap };
  }
}
