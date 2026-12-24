package top.raymor.alter.node.hit;

import de.robv.android.xposed.XC_MethodHook;
import de.robv.android.xposed.XposedBridge;
import de.robv.android.xposed.XposedHelpers;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.HashMap;
import java.util.Map;

/** Each invocation uses the exact member resolved by the startup check. */
final class HitReflection {
    private final ClassLoader loader;
    private final Map<String, Class<?>> classes = new HashMap<>();
    private final Map<String, Method> methods = new HashMap<>();
    private final Map<String, Field> fields = new HashMap<>();
    private final Map<String, Constructor<?>> constructors = new HashMap<>();
    private volatile String lastMember = "HIT reflection initialization";

    HitReflection(ClassLoader loader) { this.loader = loader; }
    String lastMember() { return lastMember; }

    Class<?> type(String name) {
        lastMember = name;
        return classes.computeIfAbsent(name, key -> XposedHelpers.findClass(key, loader));
    }

    void method(String key, Class<?> owner, String name, Class<?>... args) {
        lastMember = owner.getName() + "." + name;
        for (Class<?> base = owner; base != null; base = base.getSuperclass()) {
            try {
                methods.put(key, XposedHelpers.findMethodExact(base, name, (Object[]) args));
                return;
            } catch (NoSuchMethodError ignored) {}
        }
        throw new NoSuchMethodError(lastMember);
    }

    Method member(String key) { return methods.get(key); }
    Class<?> returns(String key) { return member(key).getReturnType(); }

    XC_MethodHook.Unhook hook(String key, XC_MethodHook callback) {
        Method method = member(key);
        lastMember = method.getDeclaringClass().getName() + "." + method.getName();
        return XposedBridge.hookMethod(method, callback);
    }

    void field(String key, Class<?> owner, String name) {
        lastMember = owner.getName() + "." + name;
        fields.put(key, XposedHelpers.findField(owner, name));
    }

    Object get(String key, Object target) throws Exception {
        Field field = fields.get(key);
        lastMember = field.getDeclaringClass().getName() + "." + field.getName();
        return field.get(target);
    }

    void constructor(String key, Class<?> owner, Class<?>... args) throws Exception {
        lastMember = owner.getName() + ".<init>";
        Constructor<?> constructor = owner.getDeclaredConstructor(args);
        constructor.setAccessible(true);
        constructors.put(key, constructor);
    }

    Object create(String key, Object... args) throws Exception {
        Constructor<?> constructor = constructors.get(key);
        lastMember = constructor.getDeclaringClass().getName() + ".<init>";
        return constructor.newInstance(args);
    }

    Object call(String key, Object receiver, Object... args) throws Exception {
        Method method = methods.get(key);
        lastMember = method.getDeclaringClass().getName() + "." + method.getName();
        try { return method.invoke(receiver, args); }
        catch (InvocationTargetException e) {
            Throwable cause = e.getCause();
            if (cause instanceof Exception x) throw x;
            if (cause instanceof Error x) throw x;
            throw e;
        }
    }
}
