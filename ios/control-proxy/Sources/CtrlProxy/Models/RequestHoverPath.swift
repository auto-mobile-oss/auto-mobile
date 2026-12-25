import Foundation

public struct HoverPathPoint: Codable, Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var durationMs: Int?
    public var distance: Double?

    public init(x: Double, y: Double, durationMs: Int? = nil, distance: Double? = nil) {
        self.x = x; self.y = y; self.durationMs = durationMs; self.distance = distance
    }
}

public struct RequestHoverPath: Decodable, Sendable, CommandPayload {
    public enum ToolType: String, Codable, Sendable { case stylus, mouse }
    public var requestId: String?
    public var frameContext: String?
    public var points: [HoverPathPoint]
    public var toolType: ToolType
}

public enum HoverPathPlan {
    public static func validate(_ points: [HoverPathPoint]) throws {
        guard !points.isEmpty, points.count <= 2000 else {
            throw CommandError.invalidParameter("points", "need 1 to 2000 hover points")
        }
        var total = 0
        for (index, p) in points.enumerated() {
            guard p.x.isFinite, p.y.isFinite, (p.durationMs ?? 0) >= 0,
                  (p.durationMs ?? 0) <= 20000, (p.distance ?? 0.5).isFinite,
                  (0 ... 1).contains(p.distance ?? 0.5)
            else { throw CommandError.invalidParameter("points", "invalid hover point") }
            if index > 0 { total += p.durationMs ?? 200 }
        }
        guard total <= 20000 else { throw CommandError.invalidParameter("points", "hover exceeds 20000 ms") }
    }
}

/// Mouse moves are deliberately real: public hover's one zero-length move is ineffective.
public struct MouseHoverPlan: Sendable {
    public struct Move: Equatable, Sendable {
        public var x: Double
        public var y: Double
        public var offset: Double
        public var duration: Double
    }

    public var start: Move
    public var moves: [Move]

    public init(points: [HoverPathPoint]) throws {
        try HoverPathPlan.validate(points)
        let first = points[0]
        // Stay inside the screen near the left edge as well as at an ordinary point.
        let adjacentX = first.x >= 1 ? first.x - 1 : first.x + 1
        start = Move(x: adjacentX, y: first.y, offset: 0, duration: 0)
        moves = [Move(x: first.x, y: first.y, offset: 0, duration: 0.016)]
        var previous = first
        var offset = 0.016
        for point in points.dropFirst() {
            let duration = Double(point.durationMs ?? 200) / 1000
            // Holds need time, but must not replace the two actual moves.
            moves.append(Move(x: point.x, y: point.y, offset: offset, duration: duration))
            offset += duration
            previous = point
        }
        if !points.dropFirst().contains(where: { $0.x != first.x || $0.y != first.y }) {
            let x = previous.x >= 1 ? previous.x - 1 : previous.x + 1
            moves.append(Move(x: x, y: previous.y, offset: offset, duration: 0.016))
            moves.append(Move(x: previous.x, y: previous.y, offset: offset + 0.016, duration: 0.016))
        }
    }
}
