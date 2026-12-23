#import <Foundation/Foundation.h>
#import <JavaScriptCore/JavaScriptCore.h>
#import <Security/Security.h>
#import <mach-o/getsect.h>
#import <mach-o/ldsyms.h>
#import <xpc/xpc.h>

static NSDictionary *query(NSString *service, NSString *account) {
    return @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
             (__bridge id)kSecAttrService: service, (__bridge id)kSecAttrAccount: account};
}

static NSDictionary *changes(NSString *value) {
    return @{(__bridge id)kSecValueData: [value dataUsingEncoding:NSUTF8StringEncoding]};
}

// Only expose the four operations used by the bundled TypeScript. No JS file
// loader, shell or external native modules run with the helper's identity.
static JSValue *securityAPI(JSContext *context) {
    JSValue *api = [JSValue valueWithNewObjectInContext:context];
    api[@"copyMatching"] = ^NSDictionary *(NSString *service, NSString *account) {
        NSMutableDictionary *match = [query(service, account) mutableCopy];
        match[(__bridge id)kSecReturnData] = @YES;
        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)match, &result);
        NSData *data = CFBridgingRelease(result);
        if (status) return @{@"status": @(status)};
        NSString *value = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        return value ? @{@"status": @0, @"value": value} : @{@"status": @(errSecDecode)};
    };
    api[@"update"] = ^OSStatus(NSString *service, NSString *account, NSString *value) {
        return SecItemUpdate((__bridge CFDictionaryRef)query(service, account),
                             (__bridge CFDictionaryRef)changes(value));
    };
    api[@"add"] = ^OSStatus(NSString *service, NSString *account, NSString *value) {
        NSMutableDictionary *item = [query(service, account) mutableCopy];
        [item addEntriesFromDictionary:changes(value)];
        return SecItemAdd((__bridge CFDictionaryRef)item, NULL);
    };
    api[@"remove"] = ^OSStatus(NSString *service, NSString *account) {
        return SecItemDelete((__bridge CFDictionaryRef)query(service, account));
    };
    return api;
}

// The kernel supplies the message's audit token. Also verify the sealed
// Electron scripts and nested binaries when establishing a new connection.
static bool trusted(xpc_object_t message, SecRequirementRef rule, bool checkBundle) {
    SecCodeRef sender = NULL;
    if (SecCodeCreateWithXPCMessage(message, kSecCSDefaultFlags, &sender)) return false;
    OSStatus status = SecCodeCheckValidity(sender, kSecCSDefaultFlags, rule);
    if (!status && checkBundle) {
        SecStaticCodeRef bundle = NULL;
        status = SecCodeCopyStaticCode(sender, kSecCSDefaultFlags, &bundle);
        if (!status) {
            status = SecStaticCodeCheckValidity(bundle, kSecCSStrictValidate | kSecCSCheckNestedCode, rule);
            CFRelease(bundle);
        }
    }
    CFRelease(sender);
    return status == errSecSuccess;
}

static SecRequirementRef rule;
static JSValue *module;
static JSValue *api;
static dispatch_queue_t queue;

static void acceptPeer(xpc_connection_t peer) {
    xpc_connection_set_target_queue(peer, queue);
    __block JSValue *session = nil;
    xpc_connection_set_event_handler(peer, ^(xpc_object_t message) {
        if (xpc_get_type(message) != XPC_TYPE_DICTIONARY) return;
        @autoreleasepool {
            xpc_object_t reply = xpc_dictionary_create_reply(message);
            if (!reply) return;
            NSDictionary *result = @{@"status": @(errSecAuthFailed)};
            if (trusted(message, rule, session == nil)) {
                if (!session) session = [module invokeMethod:@"connect" withArguments:@[api]];
                NSString *input = @(xpc_dictionary_get_string(message, "request") ?: "");
                result = [[session callWithArguments:@[input]] toDictionary];
                if (!result || module.context.exception) result = @{@"status": @(errSecParam)};
            }
            NSData *json = [NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
            NSString *output = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
            xpc_dictionary_set_string(reply, "response", output.UTF8String);
            xpc_connection_send_message(xpc_dictionary_get_remote_connection(message), reply);
        }
    });
    xpc_connection_activate(peer);
}

int main(void) {
    @autoreleasepool {
#ifdef HVC_KEYCHAIN_TEST
        if (SecKeychainSetUserInteractionAllowed(false)) return 1;
#endif
        if (SecRequirementCreateWithString(CFSTR(CLIENT_REQUIREMENT), kSecCSDefaultFlags, &rule)) return 1;
        unsigned long size = 0;
        const uint8_t *source = getsectiondata(&_mh_execute_header, "__TEXT", "__hvc_keychain", &size);
        if (!source || !size) return 1;
        JSContext *context = [JSContext new];
        [context evaluateScript:[[NSString alloc] initWithBytes:source length:size encoding:NSUTF8StringEncoding]];
        module = context[@"HVCKeychain"];
        if (context.exception || !module.isObject) return 1;
        api = securityAPI(context);
        queue = dispatch_queue_create("dev.hivevibe.code.keychain", DISPATCH_QUEUE_SERIAL);
        xpc_main(acceptPeer);
    }
}
