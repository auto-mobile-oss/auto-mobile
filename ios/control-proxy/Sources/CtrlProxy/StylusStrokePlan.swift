import Foundation

public struct StylusOptions: Codable, Equatable, Sendable {
    public var pressure: Double?
    public var tilt: Double?
    public var orientation: Double?

    public init(pressure: Double? = nil, tilt: Double? = nil, orientation: Double? = nil) {
        self.pressure = pressure
        self.tilt = tilt
        self.orientation = orientation
    }
}

public struct StylusSample: Codable, Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var z: Double
    /// Normalized pressure; only the helper converts it to raw HID force.
    public var pressure: Double
    public var altitude: Double
    public var azimuth: Double
    public var range: Bool
    public var touch: Bool
    public var delayMs: Int

    public var rawPressure: Double { pressure * 700 }
}

public enum StylusScreenOrientation: Int, Sendable, CaseIterable {
    case portrait = 1, portraitUpsideDown = 2, landscapeLeft = 3, landscapeRight = 4
}

public struct StylusScreen: Sendable {
    public var width: Double
    public var height: Double
    public var orientation: StylusScreenOrientation

    public init(width: Double, height: Double, orientation: StylusScreenOrientation) {
        self.width = width
        self.height = height
        self.orientation = orientation
    }

    /// Invert the interface rotation to get the display's native portrait coordinates.
    public func normalized(x: Double, y: Double) throws -> (x: Double, y: Double) {
        guard width.isFinite, height.isFinite, width > 0, height > 0, x.isFinite, y.isFinite else {
            throw CommandError.invalidParameter("point", "non-finite point or invalid screen size")
        }
        let native: (Double, Double)
        switch orientation {
        case .portrait: native = (x, y)
        case .portraitUpsideDown: native = (width - x, height - y)
        case .landscapeLeft: native = (width - y, x)
        case .landscapeRight: native = (y, height - x)
        }
        let result = (x: native.0 / width, y: native.1 / height)
        guard (0 ... 1).contains(result.x), (0 ... 1).contains(result.y) else {
            throw CommandError.invalidParameter("point", "outside the display")
        }
        return result
    }
}

public enum StylusStrokePlan {
    private static func sample(
        _ point: PathGesturePoint, screen: StylusScreen, defaults: StylusOptions, delay: Int,
        touch: Bool, range: Bool = true, z: Double = 0
    )
        throws -> StylusSample
    {
        let p = try screen.normalized(x: point.x, y: point.y)
        let pressure = touch ? point.pressure ?? defaults.pressure ?? 1 : 0
        let altitude = point.tilt ?? defaults.tilt ?? 0
        let azimuth = point.orientation ?? defaults.orientation ?? 0
        guard pressure.isFinite, (0 ... 1).contains(pressure), altitude.isFinite,
              (0 ... Double.pi / 2).contains(altitude), azimuth.isFinite,
              (-Double.pi ... Double.pi).contains(azimuth), z.isFinite, (0 ... 1).contains(z)
        else { throw CommandError.invalidParameter("stylus", "invalid pressure, tilt, orientation or distance") }
        return StylusSample(
            x: p.x,
            y: p.y,
            z: z,
            pressure: pressure,
            altitude: altitude,
            azimuth: azimuth,
            range: range,
            touch: touch,
            delayMs: delay
        )
    }

    public static func tap(
        x: Double,
        y: Double,
        holdMs: Int,
        stylus: StylusOptions,
        screen: StylusScreen
    )
        throws -> [StylusSample]
    {
        try path(points: [
            PathGesturePoint(x: x, y: y, offsetMs: 0),
            PathGesturePoint(x: x, y: y, offsetMs: max(40, holdMs)),
        ], stylus: stylus, screen: screen)
    }

    /// Absolute per-vertex timing becomes 16 ms interpolated samples, including holds and axes.
    public static func path(
        points: [PathGesturePoint],
        stylus: StylusOptions,
        screen: StylusScreen
    )
        throws -> [StylusSample]
    {
        let points = try PathGesturePlan.validate(points)
        var result = try [sample(points[0], screen: screen, defaults: stylus, delay: 0, touch: true)]
        for index in 1 ..< points.count {
            let a = points[index - 1], b = points[index]
            // Validate endpoints even when a zero-duration segment has no interpolation.
            _ = try sample(b, screen: screen, defaults: stylus, delay: 0, touch: true)
            let duration = b.offsetMs - a.offsetMs
            let steps = max(1, Int(ceil(Double(duration) / 16)))
            var previous = 0
            for step in 1 ... steps {
                let t = Double(step) / Double(steps)
                let offset = Int((Double(duration) * t).rounded())
                let point = PathGesturePoint(
                    x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, offsetMs: 0,
                    pressure: interpolate(a.pressure ?? stylus.pressure ?? 1, b.pressure ?? stylus.pressure ?? 1, t),
                    tilt: interpolate(a.tilt ?? stylus.tilt ?? 0, b.tilt ?? stylus.tilt ?? 0, t),
                    orientation: interpolate(
                        a.orientation ?? stylus.orientation ?? 0,
                        b.orientation ?? stylus.orientation ?? 0,
                        t
                    )
                )
                try result.append(sample(
                    point,
                    screen: screen,
                    defaults: stylus,
                    delay: offset - previous,
                    touch: true
                ))
                previous = offset
            }
        }
        var up = result[result.count - 1]
        up.touch = false; up.pressure = 0; up.delayMs = 0
        result.append(up)
        up.range = false
        result.append(up)
        return result
    }

    private static func interpolate(_ a: Double, _ b: Double, _ t: Double) -> Double { a + (b - a) * t }

    public static func hover(points: [HoverPathPoint], screen: StylusScreen) throws -> [StylusSample] {
        try HoverPathPlan.validate(points)
        var timeline: [PathGesturePoint] = []
        var offset = 0
        for (index, point) in points.enumerated() {
            if index > 0 { offset += point.durationMs ?? 200 }
            timeline.append(PathGesturePoint(x: point.x, y: point.y, offsetMs: offset))
        }
        var result: [StylusSample] = []
        for (index, point) in timeline.enumerated() {
            let duration = index == 0 ? 0 : point.offsetMs - timeline[index - 1].offsetMs
            let steps = max(1, Int(ceil(Double(duration) / 16)))
            let previous = timeline[max(0, index - 1)]
            let fromZ = points[max(0, index - 1)].distance ?? 0.5
            let toZ = points[index].distance ?? 0.5
            var elapsed = 0
            for step in 1 ... steps {
                let t = Double(step) / Double(steps)
                let next = Int((Double(duration) * t).rounded())
                let p = PathGesturePoint(
                    x: interpolate(previous.x, point.x, t),
                    y: interpolate(previous.y, point.y, t),
                    offsetMs: 0
                )
                try result.append(sample(
                    p,
                    screen: screen,
                    defaults: StylusOptions(),
                    delay: next - elapsed,
                    touch: false,
                    z: interpolate(fromZ, toZ, t)
                ))
                elapsed = next
            }
        }
        var exit = result[result.count - 1]
        exit.range = false; exit.delayMs = 0
        result.append(exit)
        return result
    }
}
