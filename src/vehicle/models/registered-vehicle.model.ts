import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from 'sequelize-typescript';
import { Location } from 'src/location/models/location.model';
import { Vehicle } from 'src/vehicle/models/vehicle.model';

@Table({
  tableName: 'registered_vehicles',
  indexes: [{ unique: true, fields: ['vehicle_number'] }],
})
export class RegisteredVehicle extends Model {
  @Column({
    type: DataType.UUID,
    defaultValue: DataType.UUIDV4,
    primaryKey: true,
  })
  declare id: string;

  @ForeignKey(() => Vehicle)
  @Column({
    type: DataType.UUID,
    allowNull: false,
  })
  vehicle_id: string;

  @BelongsTo(() => Vehicle)
  vehicle: Vehicle;

  @ForeignKey(() => Location)
  @Column({
    type: DataType.UUID,
    allowNull: false,
  })
  location_id: string;

  @BelongsTo(() => Location)
  location: Location;

  @Column({
    type: DataType.STRING,
    allowNull: false,
  })
  vehicle_number: string;

  @Column({
    type: DataType.STRING,
    allowNull: false,
    defaultValue: 'available', // e.g. 'available', 'maintenance', 'rented'
  })
  status: string;
}
