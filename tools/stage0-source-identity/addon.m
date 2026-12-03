#import <Cocoa/Cocoa.h>
#include <node_api.h>
#include <fcntl.h>
#include <unistd.h>
#include <string.h>

// Disposable one-window research overlay; not an authorization mechanism.
static napi_env env0; static napi_ref inject0, done0; static NSString *source0;
static NSView *overlay0; static BOOL attempted0; static BOOL directory0;
static BOOL injectOnEnter0, beforeEnter0, entered0, injectionOK0;
static BOOL inject_sample(void) {
    napi_handle_scope scope;
    if (napi_open_handle_scope(env0,&scope)!=napi_ok) return NO;
    napi_value global, cb, ignored, exception; napi_get_global(env0,&global); napi_get_reference_value(env0,inject0,&cb);
    if (napi_call_function(env0,global,cb,0,NULL,&ignored)!=napi_ok) {
        napi_get_and_clear_last_exception(env0,&exception); napi_close_handle_scope(env0,scope); return NO;
    }
    napi_close_handle_scope(env0,scope); return YES;
}
static void done(int fd, const char *status, BOOL reference, BOOL rawPresent) {
    napi_handle_scope scope;
    if (napi_open_handle_scope(env0, &scope)!=napi_ok) { if(fd>=0) close(fd); return; }
    napi_value global, cb, args[4], ignored;
    napi_get_global(env0,&global); napi_get_reference_value(env0,done0,&cb);
    napi_create_int32(env0,fd,&args[0]); napi_create_string_utf8(env0,status,NAPI_AUTO_LENGTH,&args[1]);
    napi_get_boolean(env0,reference,&args[2]); napi_get_boolean(env0,rawPresent,&args[3]);
    if (napi_call_function(env0,global,cb,4,args,&ignored)!=napi_ok && fd>=0) close(fd);
    napi_close_handle_scope(env0,scope);
}
@interface IdentityOverlay : NSView <NSDraggingDestination> @end
@implementation IdentityOverlay
- (instancetype)initWithFrame:(NSRect)frame {
    if ((self=[super initWithFrame:frame])) [self registerForDraggedTypes:@[NSPasteboardTypeFileURL]];
    return self;
}
- (void)drawRect:(NSRect)rect {
    [[NSColor colorWithCalibratedRed:.90 green:.94 blue:1 alpha:1] setFill]; NSRectFill(self.bounds);
    [@"只拖入本轮专用 source" drawAtPoint:NSMakePoint(25,80) withAttributes:@{NSFontAttributeName:[NSFont systemFontOfSize:18]}];
}
- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)sender {
    if (beforeEnter0 && !injectionOK0) {
        entered0=YES; attempted0=YES; done(-1,"entered-too-early",NO,NO); return NSDragOperationNone;
    }
    if (beforeEnter0 && injectionOK0) entered0=YES;
    if (injectOnEnter0 && !entered0) {
        entered0=YES; injectionOK0=inject_sample();
        if (!injectionOK0) { done(-1,"injection-failed",NO,NO); return NSDragOperationNone; }
    }
    return NSDragOperationCopy;
}
- (BOOL)performDragOperation:(id<NSDraggingInfo>)sender {
    if (attempted0) return NO; attempted0=YES;
    NSPasteboard *board=sender.draggingPasteboard;
    BOOL rawPresent=[board.types containsObject:NSPasteboardTypeFileURL];
    NSArray *items=[board readObjectsForClasses:@[[NSURL class]] options:@{NSPasteboardURLReadingFileURLsOnlyKey:@YES}];
    if(items.count!=1) { done(-1,"invalid-item-count",NO,rawPresent); return NO; }
    NSURL *url=items[0]; BOOL isRef=url.isFileReferenceURL;
    NSString *actual=url.filePathURL.path.stringByResolvingSymlinksInPath;
    NSString *held=[[source0 stringByDeletingLastPathComponent] stringByAppendingPathComponent:@"original-held"];
    BOOL samplePath=[actual isEqualToString:source0.stringByResolvingSymlinksInPath];
    if (injectOnEnter0 || beforeEnter0) samplePath=samplePath || [actual isEqualToString:held.stringByResolvingSymlinksInPath];
    if (!url.isFileURL || !isRef || !samplePath) {
        done(-1,"not-sample-reference",isRef,rawPresent); return NO;
    }
    // Only the isolated sample is modified; no product authorization is conferred.
    if (((injectOnEnter0 || beforeEnter0) && !injectionOK0) || (!injectOnEnter0 && !beforeEnter0 && !inject_sample())) {
        done(-1,"injection-failed",isRef,rawPresent); return NO;
    }
    int flags=O_RDONLY|O_NOFOLLOW|O_NONBLOCK|(directory0 ? O_DIRECTORY : 0);
    int fd=open(url.fileSystemRepresentation,flags);
    if(fd<0) { done(-1,"reference-open-failed",isRef,rawPresent); return NO; }
    done(fd,"reference-opened",isRef,rawPresent); return YES;
}
@end
static napi_value install(napi_env env,napi_callback_info info) {
    size_t count=7,size=0,len=0; void *bytes=NULL; napi_value a[7],out; napi_valuetype t1,t2; bool directory=false, early=false, pre=false;
    napi_get_undefined(env,&out); napi_get_cb_info(env,info,&count,a,NULL,NULL);
    if (count!=7 || napi_get_buffer_info(env,a[0],&bytes,&size)!=napi_ok || size!=sizeof(void *)) { napi_throw_error(env,NULL,"invalid native view"); return out; }
    napi_typeof(env,a[3],&t1); napi_typeof(env,a[4],&t2);
    if (overlay0 || t1!=napi_function || t2!=napi_function || napi_get_value_bool(env,a[6],&pre)!=napi_ok || napi_get_value_bool(env,a[5],&early)!=napi_ok || (pre && early) || napi_get_value_bool(env,a[2],&directory)!=napi_ok || napi_get_value_string_utf8(env,a[1],NULL,0,&len)!=napi_ok || !len || len>4096) { napi_throw_error(env,NULL,"invalid arguments"); return out; }
    char *buf=calloc(len+1,1); if(!buf) { napi_throw_error(env,NULL,"allocation failure"); return out; }
    napi_get_value_string_utf8(env,a[1],buf,len+1,&len); source0=[NSString stringWithUTF8String:buf]; free(buf);
    void *ptr=NULL; memcpy(&ptr,bytes,sizeof(ptr)); NSView *parent=(__bridge NSView *)ptr;
    if(!source0 || ![source0.lastPathComponent isEqualToString:@"source"] || !parent || ![parent isKindOfClass:NSView.class] || !NSThread.isMainThread) { napi_throw_error(env,NULL,"invalid view or sample"); return out; }
    env0=env; directory0=directory; injectOnEnter0=early; beforeEnter0=pre; napi_create_reference(env,a[3],1,&inject0); napi_create_reference(env,a[4],1,&done0);
    overlay0=[[IdentityOverlay alloc] initWithFrame:parent.bounds]; overlay0.autoresizingMask=NSViewWidthSizable|NSViewHeightSizable;
    [parent addSubview:overlay0 positioned:NSWindowAbove relativeTo:nil]; return out;
}
static napi_value mark_preinjected(napi_env env,napi_callback_info info) {
    napi_value out; napi_get_undefined(env,&out);
    if (!overlay0 || !beforeEnter0 || entered0 || attempted0 || injectionOK0) { napi_throw_error(env,NULL,"cannot mark pre-injection"); return out; }
    injectionOK0=YES; return out;
}
static napi_value init(napi_env env,napi_value exports) {
    napi_value f; napi_create_function(env,"install",NAPI_AUTO_LENGTH,install,NULL,&f); napi_set_named_property(env,exports,"install",f);
    napi_create_function(env,"markPreinjected",NAPI_AUTO_LENGTH,mark_preinjected,NULL,&f); napi_set_named_property(env,exports,"markPreinjected",f); return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME,init)
