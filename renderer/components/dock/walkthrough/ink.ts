export function framePoint(x: number, y: number, bounds: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
                           width: number, height: number) {
  return {
    x: Math.min(width, Math.max(0, (x - bounds.left) * width / bounds.width)),
    y: Math.min(height, Math.max(0, (y - bounds.top) * height / bounds.height)),
  };
}
