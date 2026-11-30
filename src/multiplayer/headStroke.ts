interface Point { x: number; y: number }

// Threshold in the renderer's logical pixels, independent of window size and DPI.
const MIN_PASS = 14;

export class HeadStroke {
  private origin: Point | null = null;
  private direction: Point | null = null;
  private furthest = 0;
  private turns = 0;
  private lastMoveAt = 0;

  reset(): void {
    this.origin = null;
    this.direction = null;
    this.furthest = 0;
    this.turns = 0;
  }

  move(point: Point, now: number): boolean {
    if (now - this.lastMoveAt > 700) this.reset();
    this.lastMoveAt = now;
    if (!this.origin) {
      this.origin = point;
      return false;
    }
    if (this.turns >= 2) return false;
    const dx = point.x - this.origin.x;
    const dy = point.y - this.origin.y;
    if (!this.direction) {
      const distance = Math.hypot(dx, dy);
      if (distance >= MIN_PASS) {
        this.direction = { x: dx / distance, y: dy / distance };
        this.furthest = distance;
      }
      return false;
    }
    const along = dx * this.direction.x + dy * this.direction.y;
    this.furthest = Math.max(this.furthest, along);
    if (this.furthest - along < MIN_PASS) return false;
    this.direction = { x: -this.direction.x, y: -this.direction.y };
    this.furthest = -along;
    this.turns += 1;
    return this.turns === 2;
  }
}
