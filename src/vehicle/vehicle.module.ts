import { Module } from '@nestjs/common';
import { SequelizeModule } from '@nestjs/sequelize';
import { Vehicle } from './models/vehicle.model';
import { RegisteredVehicle } from './models/registered-vehicle.model';

@Module({
  imports: [SequelizeModule.forFeature([Vehicle, RegisteredVehicle])],
  exports: [SequelizeModule],
})
export class VehicleModule {}
