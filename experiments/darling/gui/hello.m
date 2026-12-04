// A window with a control in it, declared by hand.
//
// Darling's system image ships AppKit but not Apple's headers, and Apple's Command
// Line Tools are not something this repository can download or redistribute. So the
// only way to build a Cocoa program here is to declare the handful of entry points
// it uses against the frameworks Darling already has.
//
// It is enough to prove the thing this PoC is about: a Mach-O program that calls
// AppKit, run by darlingserver, puts a real window on the X display the worker
// streams — with a coloured content view and an NSTextField that renders its string,
// which means CoreText and the control drawing path work too.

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

@interface NSColor : NSObject
+ (id)colorWithCalibratedRed:(CGFloat)r green:(CGFloat)g blue:(CGFloat)b alpha:(CGFloat)a;
@end

@interface NSView : NSObject
- (void)addSubview:(id)view;
@end

@interface NSWindow : NSObject
- (id)initWithContentRect:(CGRect)rect styleMask:(NSUInteger)mask backing:(NSUInteger)backing defer:(int)defer;
- (void)setTitle:(NSString *)title;
- (void)setBackgroundColor:(id)color;
- (id)contentView;
- (void)makeKeyAndOrderFront:(id)sender;
- (void)center;
@end

@interface NSTextField : NSObject
- (id)initWithFrame:(CGRect)rect;
- (void)setStringValue:(NSString *)string;
@end

@interface NSApplication : NSObject
+ (id)sharedApplication;
- (void)setActivationPolicy:(long)policy;
- (void)run;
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
    objc_msgSend(window, sel_registerName("setBackgroundColor:"),
                 objc_msgSend(objc_getClass("NSColor"),
                              sel_registerName("colorWithCalibratedRed:green:blue:alpha:"),
                              0.15, 0.35, 0.85, 1.0));

    // A label is the smallest thing that proves the control and text paths drew
    // something, not just that a window was created.
    CGRect label = { 40, 120, 400, 60 };
    id field = objc_msgSend(objc_getClass("NSTextField"), sel_registerName("alloc"));
    field = objc_msgSend(field, sel_registerName("initWithFrame:"), label);
    objc_msgSend(field, sel_registerName("setStringValue:"), stringWithUTF8("Hello from Darling"));
    objc_msgSend(objc_msgSend(window, sel_registerName("contentView")),
                 sel_registerName("addSubview:"), field);

    objc_msgSend(window, sel_registerName("center"));
    objc_msgSend(window, sel_registerName("makeKeyAndOrderFront:"), (id)0);

    NSLog(stringWithUTF8("EZIL-DARLING-WINDOW: control shown"));
    objc_msgSend(app, sel_registerName("run"));
    return 0;
}
