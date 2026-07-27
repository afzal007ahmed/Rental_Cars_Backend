import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotAcceptableException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { BookingDto } from './dto/booking-dto';
import { BookingsService } from './bookings.service';
import { BookingUpdateDto } from './dto/booking-update-dto';
import { isValidDate } from 'src/utils/dateValidator';
import { BookingGuard } from 'src/guards/booking.guard';

@Controller('bookings')
export class BookingsController {
  constructor(private readonly bookingService: BookingsService) {}
  @Post('/')
  async bookAVehicle(@Body() body: BookingDto, @Request() req: any) {
    const endDateTime = new Date(`${body.toDate}T${body.end_time}`);
    const startDateTime = new Date(`${body.startDate}T${body.start_time}`);

    if (!isValidDate(body.toDate) || !isValidDate(body.startDate)) {
      throw new NotAcceptableException('Dates are not in the correct format.');
    }
    if (startDateTime >= endDateTime) {
      throw new BadRequestException("It's not a valid range.");
    }
    if (startDateTime < new Date()) {
      throw new BadRequestException('startDate must be in the future.');
    }

    return await this.bookingService.bookAVehicle(
      body.locationId,
      body.vehicleId,
      body.startDate,
      body.toDate,
      req.user,
      body.start_time,
      body.end_time,
      body.lock_key,
      body.guestName,
      body.guestEmail,
      body.drop_location_id,
    );
  }
  @UseGuards(BookingGuard)
  @Get('/all')
  async getBookingsOfAUser(@Request() req: any) {
    if (req.user.guest) {
      throw new BadRequestException('Please make account to see your bookings');
    }
    return this.bookingService.getAllBookingsOfAUser(req.user.id);
  }
  @UseGuards(BookingGuard)
  @Get('/:id')
  async getBookingById(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    if (!id) {
      throw new BadRequestException('Please send a valid booking id.');
    }
    return await this.bookingService.getABooking(req.user.id, id);
  }
  @UseGuards(BookingGuard)
  @Delete('/:id')
  async cancelBooking(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return await this.bookingService.cancelBooking(req.user.id, id);
  }
  @UseGuards(BookingGuard)
  @Patch('/:id')
  async updateBookingById(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() data: BookingUpdateDto,
  ) {
    const start_date: string = data.start_date;
    const end_date: string = data.end_date;

    if (start_date) {
      if (!isValidDate(start_date)) {
        throw new BadRequestException('Start date is invalid');
      }
    }
    if (end_date) {
      if (!isValidDate(end_date)) {
        throw new BadRequestException('end date is invalid');
      }
    }

    return await this.bookingService.updateBookingBytId(req.user, id, data);
  }
}
