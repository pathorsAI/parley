import Foundation

/// Whether `error` only says the work was cancelled — Swift task cancellation,
/// or URLSession's `cancelled` for a request torn down mid-flight (SwiftUI
/// cancels a `.task` or `.refreshable` when the view redraws or goes away).
/// That is not a failure to show: nothing went wrong on the network or the
/// server, and whatever started the work is either gone or has started newer
/// work of its own.
public func isCancellation(_ error: Error) -> Bool {
    if error is CancellationError { return true }
    if let url = error as? URLError, url.code == .cancelled { return true }
    let ns = error as NSError
    return ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled
}
