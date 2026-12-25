// Private simulator HID SPI, matching the measured virtual-service callback ABI.
#import <Foundation/Foundation.h>
#include <CoreFoundation/CoreFoundation.h>
#include <dispatch/dispatch.h>
#include <mach/mach_time.h>
#include <math.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <pthread.h>

typedef struct __IOHIDEvent *IOHIDEventRef;
typedef struct __IOHIDEventSystemClient *IOHIDEventSystemClientRef;
typedef double IOHIDFloat;
typedef struct __IOHIDServiceClient *IOHIDServiceClientRef;
typedef uint32_t IOOptionBits;

enum { kTransducerHand = 3 };
enum { kMaskRange = 1 << 0, kMaskTouch = 1 << 1, kMaskPosition = 1 << 2,
       kMaskIdentity = 1 << 5, kMaskAttribute = 1 << 6 };
#define DIG(n) ((11 << 16) | (n))
enum { fRange = DIG(8), fTouch = DIG(9), fPressure = DIG(10),
       fAltitude = DIG(15), fAzimuth = DIG(16), fIsDisplayIntegrated = DIG(25) };

extern IOHIDEventSystemClientRef IOHIDEventSystemClientCreate(CFAllocatorRef);
extern IOHIDEventRef IOHIDEventCreateDigitizerEvent(CFAllocatorRef, uint64_t ts, uint32_t transducer, uint32_t index,
    uint32_t identity, uint32_t eventMask, uint32_t buttonMask, IOHIDFloat x, IOHIDFloat y, IOHIDFloat z,
    IOHIDFloat tipPressure, IOHIDFloat barrelPressure, Boolean range, Boolean touch, IOOptionBits options);
extern IOHIDEventRef IOHIDEventCreateDigitizerStylusEventWithPolarOrientation(CFAllocatorRef, uint64_t ts, uint32_t index,
    uint32_t identity, uint32_t eventMask, uint32_t buttonMask, IOHIDFloat x, IOHIDFloat y, IOHIDFloat z,
    IOHIDFloat tipPressure, IOHIDFloat barrelPressure, IOHIDFloat twist, IOHIDFloat altitude, IOHIDFloat azimuth,
    Boolean range, Boolean invert, IOOptionBits options);
extern void IOHIDEventAppendEvent(IOHIDEventRef parent, IOHIDEventRef child, IOOptionBits options);
extern void IOHIDEventSetIntegerValue(IOHIDEventRef, uint32_t field, CFIndex value);
extern void IOHIDEventSetFloatValue(IOHIDEventRef, uint32_t field, IOHIDFloat value);

static IOHIDEventSystemClientRef gClient;
// Virtual digitizer service (IOHIDVirtualServiceClient) so backboardd creates a digitizer with MaxHoverHeight.
typedef struct { uint32_t version; void *slot[5]; } VSCallbacks;
extern IOHIDServiceClientRef IOHIDVirtualServiceClientCreateWithCallbacks(IOHIDEventSystemClientRef, CFDictionaryRef properties, VSCallbacks *, void *target, void *refcon);
extern void IOHIDEventSystemClientScheduleWithDispatchQueue(IOHIDEventSystemClientRef, dispatch_queue_t);
extern void IOHIDEventSystemClientActivate(IOHIDEventSystemClientRef) __attribute__((weak_import));
extern Boolean IOHIDVirtualServiceClientDispatchEvent(IOHIDServiceClientRef, IOHIDEventRef);
static IOHIDServiceClientRef gVS;
static CFMutableDictionaryRef gVSProps;
// ABI order is notify, copyProperty, setProperty, copyEvent, setOutputEvent.
static pthread_mutex_t gPropsLock = PTHREAD_MUTEX_INITIALIZER;
static void cbNotify(void *t, void *r, void *svc, uintptr_t type, CFTypeRef d) {}
static Boolean cbSet(void *t, void *r, void *svc, CFStringRef key, CFTypeRef value) {
    if (!key || CFGetTypeID(key) != CFStringGetTypeID() || !value) return false;
    pthread_mutex_lock(&gPropsLock);
    CFDictionarySetValue(gVSProps, key, value);
    pthread_mutex_unlock(&gPropsLock);
    return true;
}
static CFTypeRef cbCopy(void *t, void *r, void *svc, CFStringRef key) {
    if (!key || CFGetTypeID(key) != CFStringGetTypeID()) return NULL;
    pthread_mutex_lock(&gPropsLock);
    CFTypeRef value = CFDictionaryGetValue(gVSProps, key);
    if (value) CFRetain(value);
    pthread_mutex_unlock(&gPropsLock);
    return value;
}
static void *cbCopyEvent(void *t, void *r, void *svc, uintptr_t type, void *m, uintptr_t o) { return NULL; }
static int cbOutput(void *t, void *r, void *svc, void *e) { return 0; }
static void setNum(CFStringRef k, double v) { CFNumberRef n = CFNumberCreate(NULL, kCFNumberDoubleType, &v); CFDictionarySetValue(gVSProps, k, n); CFRelease(n); }
static void setInt(CFStringRef k, int v) { CFNumberRef n = CFNumberCreate(NULL, kCFNumberIntType, &v); CFDictionarySetValue(gVSProps, k, n); CFRelease(n); }
static int createVirtualDigitizer(void) {
    gVSProps = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    int usage = 0x20;
    setInt(CFSTR("PrimaryUsagePage"), 13); setInt(CFSTR("PrimaryUsage"), usage);
    int pairs[2] = {13, usage};
    CFMutableDictionaryRef pair = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    CFNumberRef pg = CFNumberCreate(NULL, kCFNumberIntType, &pairs[0]), us = CFNumberCreate(NULL, kCFNumberIntType, &pairs[1]);
    CFDictionarySetValue(pair, CFSTR("DeviceUsagePage"), pg); CFDictionarySetValue(pair, CFSTR("DeviceUsage"), us);
    CFArrayRef arr = CFArrayCreate(NULL, (const void **)&pair, 1, &kCFTypeArrayCallBacks);
    CFDictionarySetValue(gVSProps, CFSTR("DeviceUsagePairs"), arr);
    CFDictionarySetValue(gVSProps, CFSTR("DisplayIntegrated"), kCFBooleanTrue);
    CFDictionarySetValue(gVSProps, CFSTR("Built-In"), kCFBooleanTrue);
    CFDictionarySetValue(gVSProps, CFSTR("Transport"), CFSTR("Virtual"));
    CFDictionarySetValue(gVSProps, CFSTR("Product"), CFSTR("AutoMobile Stylus Digitizer"));
    setNum(CFSTR("MaxHoverHeight"), 1.0);
    CFRelease(pg); CFRelease(us); CFRelease(pair); CFRelease(arr);
    static VSCallbacks cb = {0, {(void *)cbNotify, (void *)cbCopy, (void *)cbSet, (void *)cbCopyEvent, (void *)cbOutput}};
    IOHIDEventSystemClientScheduleWithDispatchQueue(gClient, dispatch_queue_create("vs", DISPATCH_QUEUE_SERIAL));
    if (IOHIDEventSystemClientActivate) IOHIDEventSystemClientActivate(gClient);
    gVS = IOHIDVirtualServiceClientCreateWithCallbacks(gClient, gVSProps, &cb, NULL, NULL);
    if (!gVS) { fprintf(stderr, "virtual service create failed\n"); return 1; }
    usleep(500000);
    return 0;
}

static BOOL sendSample(NSDictionary *s, BOOL previousRange, BOOL previousTouch) {
    BOOL range = [s[@"range"] boolValue], touch = [s[@"touch"] boolValue];
    uint32_t mask = kMaskPosition | kMaskAttribute;
    if (range != previousRange) mask |= kMaskRange;
    if (touch != previousTouch) mask |= kMaskTouch;
    uint64_t ts = mach_absolute_time();
    double pressure = [s[@"pressure"] doubleValue] * 700.0;
    IOHIDEventRef hand = IOHIDEventCreateDigitizerEvent(kCFAllocatorDefault, ts,
        kTransducerHand, 0, 0, mask, 0, 0, 0, 0, 0, 0, range, touch, 0);
    IOHIDEventRef child = IOHIDEventCreateDigitizerStylusEventWithPolarOrientation(
        kCFAllocatorDefault, ts, 1, 1, mask | kMaskIdentity, 0,
        [s[@"x"] doubleValue], [s[@"y"] doubleValue], [s[@"z"] doubleValue],
        pressure, 0, 0, [s[@"altitude"] doubleValue], [s[@"azimuth"] doubleValue], range, 0, 0);
    if (!hand || !child) {
        if (hand) CFRelease(hand);
        if (child) CFRelease(child);
        return NO;
    }
    IOHIDEventSetIntegerValue(hand, fIsDisplayIntegrated, 1);
    IOHIDEventSetIntegerValue(child, fIsDisplayIntegrated, 1);
    IOHIDEventSetIntegerValue(child, fTouch, touch);
    IOHIDEventSetIntegerValue(child, fRange, range);
    IOHIDEventSetFloatValue(child, fPressure, pressure);
    IOHIDEventSetFloatValue(child, fAltitude, [s[@"altitude"] doubleValue]);
    IOHIDEventSetFloatValue(child, fAzimuth, [s[@"azimuth"] doubleValue]);
    IOHIDEventAppendEvent(hand, child, 0);
    BOOL ok = IOHIDVirtualServiceClientDispatchEvent(gVS, hand);
    CFRelease(child);
    CFRelease(hand);
    return ok;
}

// Validate the entire command before dispatching its first event.
static BOOL validStroke(id stroke) {
    if (![stroke isKindOfClass:[NSArray class]] || [stroke count] == 0 || [stroke count] > 10000) return NO;
    double total = 0;
    for (id sample in stroke) {
        if (![sample isKindOfClass:[NSDictionary class]]) return NO;
        for (NSString *key in @[@"x", @"y", @"z", @"pressure", @"altitude", @"azimuth", @"delayMs", @"range", @"touch"]) {
            id value = sample[key];
            if (![value isKindOfClass:[NSNumber class]] || !isfinite([value doubleValue])) return NO;
        }
        for (NSString *key in @[@"x", @"y", @"z", @"pressure"]) {
            double value = [sample[key] doubleValue];
            if (value < 0 || value > 1) return NO;
        }
        double delay = [sample[@"delayMs"] doubleValue];
        if (delay < 0 || delay > 20000) return NO;
        total += delay;
        if (total > 20000 || ([sample[@"touch"] boolValue] && ![sample[@"range"] boolValue])) return NO;
    }
    NSDictionary *last = [stroke lastObject];
    return ![last[@"touch"] boolValue] && ![last[@"range"] boolValue];
}

int main(void) {
    @autoreleasepool {
        gClient = IOHIDEventSystemClientCreate(kCFAllocatorDefault);
        if (!gClient || createVirtualDigitizer()) {
            puts("error unable to create simulator virtual stylus digitizer");
            fflush(stdout);
            return 1;
        }
        puts("ready");
        fflush(stdout);
        char *line = NULL;
        size_t capacity = 0;
        while (getline(&line, &capacity, stdin) >= 0) {
            @autoreleasepool {
                NSData *data = [[NSString stringWithUTF8String:line] dataUsingEncoding:NSUTF8StringEncoding];
                NSError *error = nil;
                id stroke = data ? [NSJSONSerialization JSONObjectWithData:data options:NSJSONReadingFragmentsAllowed error:&error] : nil;
                if (!validStroke(stroke)) {
                    puts("error invalid stylus stroke");
                    fflush(stdout);
                    continue;
                }
                BOOL range = NO, touch = NO, ok = YES;
                NSDictionary *last = nil;
                for (NSDictionary *sample in stroke) {
                    usleep((useconds_t)([sample[@"delayMs"] doubleValue] * 1000));
                    if (!sendSample(sample, range, touch)) { ok = NO; break; }
                    range = [sample[@"range"] boolValue];
                    touch = [sample[@"touch"] boolValue];
                    last = sample;
                }
                if (!ok && last) {
                    NSMutableDictionary *release = [last mutableCopy];
                    release[@"range"] = @NO; release[@"touch"] = @NO; release[@"pressure"] = @0;
                    sendSample(release, range, touch);
                }
                puts(ok ? "ok" : "error stylus dispatch failed; stroke may have partially run");
                fflush(stdout);
            }
        }
        free(line);
        // The virtual service disappears with this process, including on runner pipe EOF.
        return 0;
    }
}
