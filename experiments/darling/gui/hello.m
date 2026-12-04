// A window, declared by hand.
//
// Darling's system image ships AppKit but not Apple's headers, and Apple's Command
// Line Tools are not something this repository can download or redistribute. So the
// only way to build a Cocoa program here is to declare the handful of entry points
// it uses against the frameworks Darling already has.
//
// It is enough to prove the thing this PoC is about: a Mach-O program that calls
// AppKit, run by darlingserver, puts a window on the X display the worker streams.

typedef double CGFloat;
typedef unsigned long NSUInteger;
typedef struct {
    CGFloat x, y, w, h;
} CGRect;

extern void *objc_getClass(const char *name);
extern void *sel_registerName(const char *name);
extern void *objc_msgSend(void *self, void *op, ...);

__attribute__((objc_root_class))
@interface NSObject {
    void *isa;
}
+ (id)alloc;
- (id)init;
@end

@interface NSString : NSObject
+ (id)stringWithUTF8String:(const char *)s;
@end

@interface NSApplication : NSObject
+ (id)sharedApplication;
- (void)setActivationPolicy:(long)policy;
- (void)run;
@end

@interface NSWindow : NSObject
- (id)initWithContentRect:(CGRect)rect styleMask:(NSUInteger)mask backing:(NSUInteger)backing defer:(int)defer;
- (void)setTitle:(NSString *)title;
- (void)makeKeyAndOrderFront:(id)sender;
- (void)center;
@end

extern void NSLog(NSString *format, ...);

static id stringWithUTF8(const char *utf8)
{
    return objc_msgSend(objc_getClass("NSString"), sel_registerName("stringWithUTF8String:"), utf8);
}

int main(void)
{
    CGRect frame = { 100, 100, 480, 320 };

    id app = objc_msgSend(objc_getClass("NSApplication"), sel_registerName("sharedApplication"));
    objc_msgSend(app, sel_registerName("setActivationPolicy:"), 0L);

    id window = objc_msgSend(objc_getClass("NSWindow"), sel_registerName("alloc"));
    window = objc_msgSend(window, sel_registerName("initWithContentRect:styleMask:backing:defer:"),
                          frame, 1UL, 2UL, 0);
    objc_msgSend(window, sel_registerName("setTitle:"), stringWithUTF8("EZiL Darling PoC"));
    objc_msgSend(window, sel_registerName("center"));
    objc_msgSend(window, sel_registerName("makeKeyAndOrderFront:"), (id)0);

    NSLog(stringWithUTF8("EZIL-DARLING-WINDOW: ordered front"));
    objc_msgSend(app, sel_registerName("run"));
    return 0;
}
