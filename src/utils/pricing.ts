const DAY_IN_MS = 1000 * 60 * 60 * 24;

export function getBillableRentalDays(
  startDate: string,
  startTime: string,
  endDate: string,
  endTime: string,
) {
  const startDateTime = new Date(`${startDate}T${startTime}`);
  const endDateTime = new Date(`${endDate}T${endTime}`);
  const durationMs = endDateTime.getTime() - startDateTime.getTime();

  return Math.max(1, Math.ceil(durationMs / DAY_IN_MS));
}
