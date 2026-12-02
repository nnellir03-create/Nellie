local mp = require 'mp'
mp.add_hook('on_load', 5, function()
    local source = mp.get_property('stream-open-filename', '')
    local host = source:match('^http://([%w%.%-]+)/')
    if host and (host:match('%.music%.126%.net$') or host == 'music.163.com') then
        mp.set_property('stream-open-filename', source:gsub('^http:', 'https:', 1))
    end
end)
