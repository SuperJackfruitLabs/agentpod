package fsops

// SetAfterCheck makes fn run between the path check and the operation, and returns the undo.
func SetAfterCheck(fn func()) (restore func()) {
	prev := afterCheck
	afterCheck = fn
	return func() { afterCheck = prev }
}
