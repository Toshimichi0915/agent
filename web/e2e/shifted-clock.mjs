const offset = Number(process.env.HORTUS_REVIEW_CLOCK_OFFSET_MS || 0)
if (offset) {
  const Real = Date
  globalThis.Date = class extends Real {
    constructor(...args) {
      if (args.length) super(...args)
      else super(Real.now() + offset)
    }
    static now() {
      return Real.now() + offset
    }
  }
}
